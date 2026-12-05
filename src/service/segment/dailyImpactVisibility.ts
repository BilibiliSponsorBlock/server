// Archived segments keep their moderation flag. Rows with no remaining metadata keep their recorded impact.
export function dailyImpactVisibility(user?: string) {
    const filter = `WHERE "shadowHidden" = 1${user ? ' AND "userID" = ?' : ""}`;
    const sql = `SELECT "UUID" FROM public."sponsorTimes" ${filter}
        UNION ALL SELECT "UUID" FROM public."archivedSponsorTimes" ${filter}`;
    return { predicate: `"segment_uuid" NOT IN (${sql})`, params: user ? [user, user] : [] };
}
