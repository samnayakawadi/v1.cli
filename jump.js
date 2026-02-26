#!/usr/bin/env node

process.on("uncaughtException", (err) => {
    if (err.code === "ERR_USE_AFTER_CLOSE") {
        console.log("\n👋 Cancelled.");
        process.exit(0);
    }
    throw err;
});

import { execSync } from "child_process";
import enquirer from "enquirer";
const { AutoComplete } = enquirer;

// ─────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────

function getDeveloperName() {
    const email = execSync("git config user.email").toString().trim().toLowerCase();
    if (!email) {
        console.error("❌ Git user.email is not configured.");
        process.exit(1);
    }
    return email.split("@")[0].replace(/[^a-z0-9-_]/gi, "").toLowerCase();
}

function branchExistsLocal(branch) {
    try {
        execSync(`git rev-parse --verify ${branch}`, { stdio: "ignore" });
        return true;
    } catch { return false; }
}

function branchExistsRemote(branch) {
    try {
        const result = execSync(`git ls-remote --heads origin ${branch}`).toString();
        return result.trim().length > 0;
    } catch { return false; }
}

function getLocalBranches() {
    return execSync("git branch --format='%(refname:short)'")
        .toString()
        .split("\n")
        .map(b => b.replace(/'/g, "").trim())
        .filter(Boolean);
}

function getRemoteBranches() {
    return execSync("git branch -r")
        .toString()
        .split("\n")
        .map(b => b.trim())
        .filter(b => b.startsWith("origin/") && !b.includes("HEAD"))
        .map(b => b.replace("origin/", "").trim())
        .filter(Boolean);
}

// Returns Map<branchName, "local" | "remote" | "both">
function getBranchSourceMap() {
    const localSet = new Set(getLocalBranches());
    const remoteSet = new Set(getRemoteBranches());
    const all = new Set([...localSet, ...remoteSet]);

    const map = new Map();
    for (const b of all) {
        const inLocal = localSet.has(b);
        const inRemote = remoteSet.has(b);
        if (inLocal && inRemote) map.set(b, "both");
        else if (inLocal) map.set(b, "local");
        else map.set(b, "remote");
    }
    return map;
}

const TAG = {
    both: "📍 both  ",
    local: "💻 local ",
    remote: "🌍 remote",
};

function buildChoices(segments, sourceMap, prefix) {
    const maxLen = Math.max(...segments.map(b => b.length));
    return segments.sort().map(segment => {
        const fullBranch = prefix ? `${prefix}/${segment}` : segment;
        const source = sourceMap.get(fullBranch) ?? "remote";
        return {
            name: `${segment.padEnd(maxLen + 2)} ${TAG[source]}`,
            value: segment,
        };
    });
}

function buildNamespaceChoices(namespaceSegments, allBranches, sourceMap) {
    const maxLen = Math.max(...namespaceSegments.map(n => n.length));
    return namespaceSegments.map(ns => {
        const under = allBranches.filter(b => b.startsWith(`${ns}/`) || b === ns);
        const tags = under.map(b => sourceMap.get(b));
        const hasLocal = tags.some(t => t === "local" || t === "both");
        const hasRemote = tags.some(t => t === "remote" || t === "both");
        const source = hasLocal && hasRemote ? "both" : hasLocal ? "local" : "remote";
        return {
            name: `${ns.padEnd(maxLen + 2)} ${TAG[source]}`,
            value: ns,
        };
    });
}

function buildTypeChoices(typeSegments, underNamespace, selectedNamespace, sourceMap) {
    const maxLen = Math.max(...typeSegments.map(t => t.length));
    return typeSegments.map(type => {
        const under = underNamespace.filter(b => b.startsWith(`${type}/`) || b === type);
        const tags = under.map(b => sourceMap.get(`${selectedNamespace}/${b}`));
        const hasLocal = tags.some(t => t === "local" || t === "both");
        const hasRemote = tags.some(t => t === "remote" || t === "both");
        const source = hasLocal && hasRemote ? "both" : hasLocal ? "local" : "remote";
        return {
            name: `${type.padEnd(maxLen + 2)} ${TAG[source]}`,
            value: type,
        };
    });
}

async function autoComplete(message, choices) {
    const prompt = new AutoComplete({
        name: "selection",
        message,
        limit: 12,
        choices,
        result(name) {
            const match = this.choices.find(c => c.name === name || c.message === name);
            return match ? match.value : name;
        },
    });
    return await prompt.run();
}

// ─────────────────────────────────────────────────────────────
// ARGS PARSING
// ─────────────────────────────────────────────────────────────

function parseArgs(argv) {
    const args = argv.slice(2);

    const allowPush = args.includes("--push");

    // --pull <branchname>
    let pullFrom = null;
    const pullIdx = args.indexOf("--pull");
    if (pullIdx !== -1 && args[pullIdx + 1] && !args[pullIdx + 1].startsWith("--")) {
        pullFrom = args[pullIdx + 1];
    }

    // --branch <branchname>  (explicit flag form)
    let branchFlagValue = null;
    const branchIdx = args.indexOf("--branch");
    if (branchIdx !== -1 && args[branchIdx + 1] && !args[branchIdx + 1].startsWith("--")) {
        branchFlagValue = args[branchIdx + 1];
    }

    // Mark all flag-consumed indices so positional arg finder skips them
    const consumedIndices = new Set();
    args.forEach((arg, i) => {
        if (arg.startsWith("--")) {
            consumedIndices.add(i);
            if (
                (arg === "--pull" || arg === "--branch") &&
                args[i + 1] &&
                !args[i + 1].startsWith("--")
            ) {
                consumedIndices.add(i + 1);
            }
        }
    });

    // Positional arg = first token not consumed by any flag
    const positionalArg = args.find((_, i) => !consumedIndices.has(i));

    // --branch takes priority over positional, both work
    const rawArg = branchFlagValue ?? positionalArg ?? null;

    return { allowPush, pullFrom, rawArg };
}

// ─────────────────────────────────────────────────────────────
// MULTI-STEP INTERACTIVE BRANCH SELECTOR
// ─────────────────────────────────────────────────────────────

async function interactiveBranchSelector() {
    console.log("🔄 Fetching remote branches...");
    execSync("git fetch origin --prune", { stdio: "ignore" });
    // NOTE: --prune only removes stale LOCAL remote-tracking pointers in
    // .git/refs/remotes/origin/ — never touches local branches or remote branches.

    const sourceMap = getBranchSourceMap();
    const allBranches = [...sourceMap.keys()].sort();

    if (allBranches.length === 0) {
        console.log("❌ No branches found.");
        process.exit(1);
    }

    // ── STEP 1: Namespace ─────────────────────────────────────
    const namespaceSegments = [...new Set(allBranches.map(b => b.split("/")[0]))].sort();
    const namespaceChoices = buildNamespaceChoices(namespaceSegments, allBranches, sourceMap);
    const selectedNamespace = await autoComplete("Step 1 — Select namespace:", namespaceChoices);

    // ── STEP 2: Type ──────────────────────────────────────────
    const underNamespace = allBranches
        .filter(b => b.startsWith(`${selectedNamespace}/`))
        .map(b => b.slice(selectedNamespace.length + 1));

    const typeSegments = [...new Set(underNamespace.map(b => b.split("/")[0]))].sort();
    const typeChoices = buildTypeChoices(typeSegments, underNamespace, selectedNamespace, sourceMap);
    const selectedType = await autoComplete("Step 2 — Select type:", typeChoices);

    // ── STEP 3: Branch name ───────────────────────────────────
    const typePrefix = `${selectedNamespace}/${selectedType}`;
    const underType = underNamespace
        .filter(b => b.startsWith(`${selectedType}/`))
        .map(b => b.slice(selectedType.length + 1));

    let finalBranch;

    if (underType.length === 0) {
        // Type itself is the leaf (e.g. development/main) — no Step 3 needed
        finalBranch = typePrefix;
        console.log(`✅ Selected: ${finalBranch}`);
    } else {
        const branchChoices = buildChoices(underType, sourceMap, typePrefix);
        const selectedName = await autoComplete(
            `Step 3 — Select branch (${typePrefix}/<name>):`,
            branchChoices
        );
        finalBranch = `${typePrefix}/${selectedName}`;
    }

    return finalBranch;
}

// ─────────────────────────────────────────────────────────────
// MAIN
// ─────────────────────────────────────────────────────────────

async function main() {
    const { allowPush, pullFrom, rawArg } = parseArgs(process.argv);
    const developer = getDeveloperName();
    const baseBranch = "development/main";

    let finalBranch;

    if (rawArg) {
        // ── DIRECT MODE ──────────────────────────────────────────────────
        // npm run jump -- feature/xyz
        // npm run jump -- --branch feature/xyz
        // npm run jump -- --branch feature/xyz --push
        // npm run jump -- --branch feature/xyz --pull development/main
        // npm run jump -- --branch feature/xyz --push --pull development/main
        finalBranch = `${developer}/${rawArg}`;
    } else {
        // ── INTERACTIVE MODE ─────────────────────────────────────────────
        // npm run jump
        // npm run jump -- --push
        // npm run jump -- --pull development/main
        // npm run jump -- --push --pull development/main
        console.log("🔎 No branch provided. Opening interactive selector...\n");
        finalBranch = await interactiveBranchSelector();
    }

    console.log("\n--------------------------------------------------");
    console.log(`👤 Developer:  ${developer}`);
    console.log(`🌿 Target:     ${finalBranch}`);
    if (pullFrom) console.log(`⬇️  Pull from:  ${pullFrom}`);
    if (allowPush) console.log(`🚀 Push:        yes`);
    console.log("--------------------------------------------------");

    if (!rawArg) {
        console.log("✅ Already fetched during selector.");
    } else {
        console.log("🔄 Fetching latest from origin...");
        execSync("git fetch origin --prune", { stdio: "inherit" });
    }

    const localExists = branchExistsLocal(finalBranch);
    const remoteExists = branchExistsRemote(finalBranch);

    console.log(`💻 Local branch exists:  ${localExists ? "Yes ✅" : "No ❌"}`);
    console.log(`🌍 Remote branch exists: ${remoteExists ? "Yes ✅" : "No ❌"}`);
    console.log("--------------------------------------------------");

    /*
    CASE MATRIX
    1. Local ❌  Remote ❌  → Create from base, --no-track (no upstream unless --push)
    2. Local ❌  Remote ✅  → Checkout tracking remote branch
    3. Local ✅  Remote ❌  → Switch only (push only if --push)
    4. Local ✅  Remote ✅  → Switch + git pull (graceful on stale upstream)

    ALL cases:
    --push   → push to origin/<finalBranch>, upstream set to same branch only
    --pull X → merge from origin/X after switch, upstream never changed
    */

    // CASE 1 ─ branch does not exist anywhere
    if (!localExists && !remoteExists) {
        console.log("🆕 Creating new branch from base...");
        execSync(`git fetch origin ${baseBranch}`, { stdio: "inherit" });

        // --no-track: branch from base commit but set NO upstream
        // upstream is only set below if --push is explicitly passed
        execSync(`git checkout -b ${finalBranch} --no-track origin/${baseBranch}`, { stdio: "inherit" });

        if (allowPush) {
            console.log("🚀 --push detected. Pushing to origin...");
            execSync(`git push -u origin ${finalBranch}`, { stdio: "inherit" });
            console.log(`✅ Branch pushed. Upstream → origin/${finalBranch}`);
        } else {
            console.log("🛑 No upstream set. No remote push.");
            console.log(`💡 Use --push to push and set upstream → origin/${finalBranch}`);
        }

        if (pullFrom) {
            console.log(`🔄 Pulling from origin/${pullFrom} ...`);
            execSync(`git pull origin ${pullFrom}`, { stdio: "inherit" });
            console.log(`✅ Pulled from origin/${pullFrom}. Upstream unchanged.`);
        }
        return;
    }

    // CASE 2 ─ exists on remote only
    if (!localExists && remoteExists) {
        console.log("📥 Checking out remote branch...");
        execSync(`git checkout -b ${finalBranch} --track origin/${finalBranch}`, { stdio: "inherit" });

        if (allowPush) {
            console.log("🚀 --push detected. Pushing to origin...");
            execSync(`git push -u origin ${finalBranch}`, { stdio: "inherit" });
            console.log(`✅ Branch pushed. Upstream → origin/${finalBranch}`);
        }

        if (pullFrom) {
            console.log(`🔄 Pulling from origin/${pullFrom} ...`);
            execSync(`git pull origin ${pullFrom}`, { stdio: "inherit" });
            console.log(`✅ Pulled from origin/${pullFrom}. Upstream unchanged.`);
        }
        return;
    }

    // CASE 3 ─ exists locally only
    if (localExists && !remoteExists) {
        console.log("📦 Switching to existing local branch...");
        execSync(`git checkout ${finalBranch}`, { stdio: "inherit" });

        if (allowPush) {
            console.log("🚀 --push detected. Pushing to origin...");
            execSync(`git push -u origin ${finalBranch}`, { stdio: "inherit" });
            console.log(`✅ Branch pushed. Upstream → origin/${finalBranch}`);
        } else {
            console.log("⚠️  Remote branch does not exist.");
            console.log("🛑 No remote push (use --push to create remote).");
        }

        if (pullFrom) {
            console.log(`🔄 Pulling from origin/${pullFrom} ...`);
            execSync(`git pull origin ${pullFrom}`, { stdio: "inherit" });
            console.log(`✅ Pulled from origin/${pullFrom}. Upstream unchanged.`);
        }
        return;
    }

    // CASE 4 ─ exists both locally and remotely
    if (localExists && remoteExists) {
        console.log("🔁 Switching to branch...");
        execSync(`git checkout ${finalBranch}`, { stdio: "inherit" });

        // Graceful pull — stale upstream warns, does not crash
        try {
            console.log("⬇️  Pulling latest changes...");
            execSync("git pull", { stdio: "inherit" });
        } catch {
            console.log("⚠️  Pull failed — upstream ref may be stale or renamed on remote.");
            console.log("💡 Tip: git branch --unset-upstream  then  git pull origin <branch>");
        }

        if (allowPush) {
            console.log("🚀 --push detected. Pushing to origin...");
            execSync(`git push -u origin ${finalBranch}`, { stdio: "inherit" });
            console.log(`✅ Branch pushed. Upstream → origin/${finalBranch}`);
        }

        if (pullFrom) {
            console.log(`🔄 Pulling from origin/${pullFrom} ...`);
            execSync(`git pull origin ${pullFrom}`, { stdio: "inherit" });
            console.log(`✅ Pulled from origin/${pullFrom}. Upstream unchanged.`);
        }
        return;
    }
}

main().catch((err) => {
    console.error("❌ Error:", err.message);
    process.exit(1);
});