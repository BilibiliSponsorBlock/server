import { RuntimeMode } from "../types/config.model";

const supportedModes = new Set<RuntimeMode>([
    "",
    "development",
    "test",
    "production",
    "mirror",
    "init-db-and-exit",
]);

export function validateServiceMode(mode: RuntimeMode | string): void {
    if (!supportedModes.has(mode as RuntimeMode)) {
        throw new Error(`Unsupported service mode: ${mode}`);
    }
}
