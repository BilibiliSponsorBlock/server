import { config } from "../../config";
export const mirrorStatus = {
    cursor: null as string | null, highWater: null as string | null,
    phase: "starting", ready: false, syncing: false, lastSuccess: null as string | null, error: null as string | null,
};
export const isMirror = (): boolean => config.mode === "mirror";
export const businessReady = (): boolean => !isMirror() || mirrorStatus.ready;
