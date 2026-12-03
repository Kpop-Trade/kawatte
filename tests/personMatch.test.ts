import assert from "node:assert/strict";
import test from "node:test";
import { detectsPerson, idsAlmostMatch, matchRegisteredPerson, sharedNameCount } from "../src/personMatch.ts";

const yamada = { staffId: "QA6331", name: "山田花子" };

test("treats a staff ID as almost the same when at most one character differs", () => {
  assert.equal(idsAlmostMatch("qa6331", "QA6331"), true);
  assert.equal(idsAlmostMatch("QA633I", "QA6331"), true);
  assert.equal(idsAlmostMatch("QA633", "QA6331"), true);
  assert.equal(idsAlmostMatch("XR9210", "QA6331"), false);
  assert.equal(idsAlmostMatch("QA6", "QA6"), false);
});

test("counts shared characters between the read name and the registered name", () => {
  assert.equal(sharedNameCount("山田花予", "山田花子"), 3);
  assert.equal(sharedNameCount("山 田", "山田花子"), 2);
  assert.equal(sharedNameCount("佐藤太郎", "山田花子"), 0);
  assert.equal(sharedNameCount("山", "山田花子"), 1);
});

test("shows the registered name and accepts the row only when two or more characters agree", () => {
  const near = matchRegisteredPerson({ staffId: "QA633I", staffName: "山田花予" }, [yamada]);
  assert.equal(near.ok, true);
  assert.equal(near.officialName, "山田花子");

  const weak = matchRegisteredPerson({ staffId: "QA633I", staffName: "佐藤" }, [yamada]);
  assert.equal(weak.ok, false);
  assert.equal(weak.officialName, "山田花子");

  assert.equal(detectsPerson({ staffId: "QA6331", staffName: "山田花子" }, yamada), true);
  assert.equal(detectsPerson({ staffId: "QA6331", staffName: "山" }, yamada), false);
  assert.equal(detectsPerson({ staffId: "XR9210", staffName: "山田花子" }, yamada), false);
  assert.equal(detectsPerson({ staffId: "ID", staffName: "山田花子" }, { staffId: "ID", name: "山田花子" }), false);
});

test("does not pick a name when two registered IDs are equally close", () => {
  const match = matchRegisteredPerson({ staffId: "QA6330", staffName: "山田花子" }, [
    yamada,
    { staffId: "QA6332", name: "山田花子" },
  ]);
  assert.equal(match.member, null);
  assert.equal(match.ok, false);
});
