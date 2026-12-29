import { afterEach, expect, test, vi } from "vitest";
import { admin, ApiError, type Connection, type Token } from "../src/lib/api";
import {
  connections, dataLoaded, listFailure, loadAll, reloadConnections,
  resetSessionData, retryFailedLists, tokens,
} from "../src/lib/store";

const saved = { id: "new", name: "Saved" } as Connection;
afterEach(() => vi.restoreAllMocks());

test("late initial load cannot replace a newer refresh", async () => {
  let release!: (tokens: Token[]) => void;
  vi.spyOn(admin, "types").mockResolvedValue([]);
  vi.spyOn(admin, "tokens").mockImplementation(() => new Promise((r) => { release = r; }));
  vi.spyOn(admin, "connections").mockResolvedValueOnce([]).mockResolvedValueOnce([saved]);
  const initial = loadAll();
  await reloadConnections();
  release([]);
  await initial;
  expect(connections()).toEqual([saved]);
  expect(dataLoaded()).toBe(true);
});

test("confirmed edits and session resets invalidate outstanding reads", async () => {
  let release!: (rows: Connection[]) => void;
  vi.spyOn(admin, "connections").mockImplementation(() => new Promise((r) => { release = r; }));
  const old = reloadConnections();
  connections.update(() => [saved]);
  release([]);
  await old;
  expect(connections()).toEqual([saved]);
  const next = reloadConnections();
  resetSessionData();
  release([saved]);
  await next;
  expect(connections()).toEqual([]);
  expect(dataLoaded()).toBe(false);
});

test("retry only reads the failed list", async () => {
  vi.spyOn(admin, "types").mockResolvedValue([]);
  vi.spyOn(admin, "tokens").mockRejectedValueOnce(new ApiError("busy", 503)).mockResolvedValue([]);
  vi.spyOn(admin, "connections").mockResolvedValue([saved]);
  await expect(loadAll()).rejects.toThrow("busy");
  expect(listFailure()).toBe(true);
  expect(connections()).toEqual([saved]);
  await retryFailedLists();
  expect(admin.connections).toHaveBeenCalledTimes(1);
  expect(admin.tokens).toHaveBeenCalledTimes(2);
  expect(listFailure()).toBe(false);
  expect(tokens()).toEqual([]);
  expect(dataLoaded()).toBe(true);
});
