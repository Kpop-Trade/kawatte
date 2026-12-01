import assert from "node:assert/strict";
import test from "node:test";
import { isRoomAdmin } from "../src/roomAccess.ts";

test("room owners and explicitly assigned admins can access admin views", () => {
  const room = { ownerUid: "owner", adminUids: ["admin"] };

  assert.equal(isRoomAdmin(room, "owner"), true);
  assert.equal(isRoomAdmin(room, "admin"), true);
});

test("staff and missing identities cannot access admin views", () => {
  const room = { ownerUid: "owner", adminUids: ["admin"] };

  assert.equal(isRoomAdmin(room, "staff"), false);
  assert.equal(isRoomAdmin(room, null), false);
  assert.equal(isRoomAdmin(undefined, "owner"), false);
});
