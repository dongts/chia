import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRelease, snoozeUntilTomorrow, updateFor } from "../src/utils/appUpdate.ts";

const raw = {
  versionCode: 7,
  versionName: "1.4.0",
  minVersionCode: 0,
  notes: "Fixes",
  url: "https://appdistribution.firebase.dev/i/abc",
};
const release = parseRelease(raw)!;
const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

test("parseRelease accepts a valid file", () => {
  assert.deepEqual(parseRelease(raw), raw);
});

test("parseRelease also accepts a JSON string (native HTTP may not parse it)", () => {
  assert.deepEqual(parseRelease(JSON.stringify(raw)), raw);
});

test("optional fields get safe defaults", () => {
  const parsed = parseRelease({ versionCode: 7, versionName: "1.4.0", url: raw.url });
  assert.equal(parsed?.minVersionCode, 0);
  assert.equal(parsed?.notes, "");
});

test("parseRelease rejects anything unusable", () => {
  for (const bad of [
    null, undefined, 1, "", "<!doctype html>", [], {},
    { ...raw, versionCode: "7" },
    { ...raw, versionCode: 1.5 },
    { ...raw, versionName: "" },
    { ...raw, url: "http://example.com" },
    { ...raw, url: "javascript:alert(1)" },
    { ...raw, url: undefined },
  ]) assert.equal(parseRelease(bad), null, JSON.stringify(bad));
});

test("only a newer version is offered", () => {
  assert.equal(updateFor(release, 6, null, NOW), "optional");
  assert.equal(updateFor(release, 7, null, NOW), null);
  assert.equal(updateFor(release, 8, null, NOW), null);
});

test("an unknown installed build is never offered an update", () => {
  assert.equal(updateFor(release, NaN, null, NOW), null);
});

test("Later hides this version for a day", () => {
  const snooze = snoozeUntilTomorrow(release, NOW);
  assert.equal(updateFor(release, 6, snooze, NOW + DAY - 1), null);
  assert.equal(updateFor(release, 6, snooze, NOW + DAY), "optional");
});

test("Later does not hide the next version", () => {
  const snooze = snoozeUntilTomorrow(release, NOW);
  assert.equal(updateFor({ ...release, versionCode: 8 }, 6, snooze, NOW + 1), "optional");
});

test("Later stops counting if the clock moved back", () => {
  const snooze = snoozeUntilTomorrow(release, NOW);
  assert.equal(updateFor(release, 6, snooze, NOW - 10 * DAY), "optional");
});

test("a broken stored snooze is ignored", () => {
  for (const bad of ["", "x", "{}", "null", "[]"]) {
    assert.equal(updateFor(release, 6, bad, NOW), "optional");
  }
});

test("required below the minimum, even when snoozed", () => {
  const required = { ...release, minVersionCode: 7 };
  assert.equal(updateFor(required, 6, snoozeUntilTomorrow(required, NOW), NOW + 1), "required");
});

test("an older required release still applies to the newest one", () => {
  const later = { ...release, versionCode: 9, minVersionCode: 7 };
  assert.equal(updateFor(later, 6, null, NOW), "required");
  assert.equal(updateFor(later, 7, null, NOW), "optional");
});

test("a minimum above the newest version cannot lock people out", () => {
  const broken = { ...release, minVersionCode: 99 };
  assert.equal(updateFor(broken, 7, null, NOW), null);
});
