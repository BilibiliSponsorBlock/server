import assert from "assert";
import { businessTables } from "../../src/service/mirror/tables";
import { businessRestoreList } from "../../src/service/mirror/snapshotArtifact";

function toc(): string[] {
    return businessTables.map((table, index) => {
        const [schema, name] = table.split(".");
        return `${index + 1}; 0 ${index + 100} TABLE DATA ${schema} ${name} owner`;
    });
}

describe("mirror archive table selection", () => {
    it("selects every exact business table while excluding private credentials and executable entries", () => {
        const data = toc();
        const extra = [
            "; Archive created by pg_dump", "100; 0 900 TABLE DATA private oauthLicenseKeys owner",
            "101; 0 901 TABLE DATA private licenseKeys owner", "102; 0 902 TABLE DATA private mirror_outbox owner",
            "103; 0 903 TABLE DATA other sponsorTimes owner", "104; 0 904 TABLE DATA public sponsorTimes_secret owner",
            "105; 0 905 FUNCTION public sponsorTimes() owner", "106; 0 906 TABLE public sponsorTimes owner",
            "108; 0 908 TABLE DATA private segment_daily_stats owner", "109; 0 909 TABLE DATA private contributor_totals owner",
            "110; 0 910 TABLE DATA private dashboard_daily_stats owner",
            "107; 0 907 SEQUENCE SET private votes_id_seq owner",
        ];
        assert.strictEqual(businessRestoreList([...data, ...extra].join("\r\n")), data.join("\n") + "\n");
    });

    it("fails closed when a required table is absent or ambiguous", () => {
        const data = toc();
        assert.throws(() => businessRestoreList(data.slice(1).join("\n")), /every mirror table/);
        assert.throws(() => businessRestoreList([...data, data[0]].join("\n")), /Duplicate snapshot table data/);
    });
});
