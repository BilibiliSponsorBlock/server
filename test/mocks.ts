import express from "express";
import { config } from "../src/config";
import { Server } from "http";
import { UserCounter } from "./mocks/UserCounter";

const app = express();

// mocks
app.use("/UserCounter", UserCounter);

export function createMockServer(callback: () => void): Server {
    return app.listen(config.mockPort, callback);
}
