import type { FastifyInstance } from "fastify";
import { paseoNotes } from "../patchnotes.js";

/** Paseo's release notes and its newest version (hosts are compared against it). */
export async function patchnotesRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/patchnotes/paseo", async () => paseoNotes());
}
