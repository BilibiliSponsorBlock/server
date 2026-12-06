import { initDb, db, privateDB } from "../src/databases/databases";
import { CONTENT_LABEL_DEFINITIONS, ContentLabelCategory } from "../src/config/contentLabelDefinitions";
import { importReferenceUploaderLabels } from "../src/dao/contentLabelRepository";

const REPOSITORY = "https://github.com/guoyunhe/bilibili-blocker";
const BATCH_SIZE = 500;

async function fetchRule(ref: string, category: ContentLabelCategory): Promise<string> {
    const url = `https://raw.githubusercontent.com/guoyunhe/bilibili-blocker/${ref}/rules/${category}.txt`;
    const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`Could not fetch ${url}: HTTP ${response.status}`);
    return response.text();
}

function parseUIDs(text: string): string[] {
    const ids = new Set<string>();
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        if (!/^[1-9]\d{0,19}$/.test(line)) throw new Error(`Invalid UID in reference rule file: ${line}`);
        ids.add(line);
    }
    return [...ids];
}

async function main(): Promise<void> {
    const rawRef = process.argv[2];
    if (!rawRef || !/^[0-9a-f]{40}$/i.test(rawRef)) {
        throw new Error("Usage: npm run import:reference-content-labels -- <40-character-git-commit>");
    }
    const ref = rawRef.toLowerCase();

    const sources: { category: ContentLabelCategory; entries: { uid: string; category: ContentLabelCategory; sourceRef: string }[] }[] = [];
    for (const category of Object.keys(CONTENT_LABEL_DEFINITIONS) as ContentLabelCategory[]) {
        const uids = parseUIDs(await fetchRule(ref, category));
        const sourceRef = `${REPOSITORY}/blob/${ref}/rules/${category}.txt`;
        sources.push({ category, entries: uids.map((uid) => ({ uid, category, sourceRef })) });
    }

    await initDb();
    let imported = 0;
    for (const { category, entries } of sources) {
        const uids = entries.map(({ uid }) => uid);
        for (let offset = 0; offset < entries.length; offset += BATCH_SIZE) {
            imported += await importReferenceUploaderLabels(entries.slice(offset, offset + BATCH_SIZE), Date.now());
        }
        process.stdout.write(`${category}: ${uids.length} UIDs read\n`);
    }
    process.stdout.write(`Reference import finished (${imported} new UID/category labels inserted from ${ref}).\n`);
}

main()
    .catch((error: unknown) => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    })
    .finally(async () => {
        await Promise.all([db.close(), privateDB.close()]);
    });
