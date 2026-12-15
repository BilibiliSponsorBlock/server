import fs from "fs";
import JSON5 from "json5";
import packageJson from "../../package.json";
import { SBSConfig } from "../types/config.model";

/** Keep application and telemetry startup on the same configuration file. */
export function readConfigFile(): SBSConfig {
    const lifecycle = process.env.npm_lifecycle_event;
    const isTestMode = lifecycle === "test" || lifecycle?.startsWith("test:")
        || process.env.npm_lifecycle_script === packageJson.scripts.test;
    const configFile = process.env.TEST_POSTGRES || isTestMode ? "config/ci.json5" : "config.json5";
    let source: string;
    try {
        source = fs.readFileSync(configFile, "utf8");
    } catch (error) {
        // Only a missing default permits the legacy filename; parse/read errors must surface.
        if (configFile !== "config.json5" || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        source = fs.readFileSync("config.json", "utf8");
    }
    return JSON5.parse<SBSConfig>(source);
}
