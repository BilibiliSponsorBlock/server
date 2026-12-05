import { config } from "../config";
import { Postgres } from "./Postgres";

if (!config.postgres?.enabled) {
    throw new Error("PostgreSQL is required. Configure postgres and set postgres.enabled=true.");
}
for (const connection of [config.postgres, config.postgresReadOnly]) {
    if (connection?.enabled && connection.privateDB && connection.privateDB !== connection.db) {
        throw new Error("Separate postgres.privateDB is no longer supported. Migrate to the private schema and remove privateDB from PostgreSQL config.");
    }
}

const db = new Postgres({
    dbSchemaFileName: config.dbSchema,
    dbSchemaFolder: config.schemaFolder,
    fileNamePrefix: "sponsorTimes",
    schema: "public",
    readOnly: config.readOnly,
    createDbIfNotExists: config.createDatabaseIfNotExist,
    postgres: {
        ...config.postgres,
        database: config.postgres.db,
    },
    postgresReadOnly: config.postgresReadOnly ? {
        ...config.postgresReadOnly,
        database: config.postgresReadOnly.db,
    } : null
});

const privateDB = new Postgres({
    dbSchemaFileName: config.privateDBSchema,
    dbSchemaFolder: config.schemaFolder,
    fileNamePrefix: "private",
    schema: "private",
    readOnly: config.readOnly,
    createDbIfNotExists: config.createDatabaseIfNotExist,
    postgres: {
        ...config.postgres,
        max: config.postgresPrivateMax ?? config.postgres.max,
        database: config.postgres.db
    },
    postgresReadOnly: config.postgresReadOnly ? {
        ...config.postgresReadOnly,
        database: config.postgresReadOnly.db
    } : null
});

async function initDb(): Promise<void> {
    await db.init();
    await privateDB.init(db.initializedNewSchema);
}

export {
    db,
    privateDB,
    initDb,
};
