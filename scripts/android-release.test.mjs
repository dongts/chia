import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRelease, installedVersion, assertNewer } from "./android-release.mjs";

const gradle = 'defaultConfig {\n versionCode 7\n versionName "1.4.0"\n}';
const version = { versionCode: 7, versionName: "1.4.0" };

test("reads the version from build.gradle", () => {
  assert.deepEqual(installedVersion(gradle), version);
  assert.throws(() => installedVersion("nothing here"), /versionCode/);
});

test("versionCode must be raised for every release", () => {
  assertNewer(version, null);
  assertNewer(version, { versionCode: 6, versionName: "1.3.2" });
  assert.throws(() => assertNewer(version, { versionCode: 7, versionName: "1.4.0" }), /versionCode/);
  assert.throws(() => assertNewer(version, { versionCode: 8, versionName: "1.5.0" }), /versionCode/);
});

test("optional releases keep the earlier minimum", () => {
  assert.equal(buildRelease({ version, previous: null }).minVersionCode, 0);
  assert.equal(buildRelease({ version, previous: { versionCode: 6, minVersionCode: 5 } }).minVersionCode, 5);
});

test("required releases set the minimum to this version", () => {
  assert.equal(buildRelease({ version, previous: { versionCode: 6, minVersionCode: 5 }, required: true }).minVersionCode, 7);
});

test("notes and link", () => {
  const r = buildRelease({ version, previous: null, notes: "  Hi  " });
  assert.equal(r.notes, "Hi");
  assert.match(r.url, /^https:\/\/appdistribution\.firebase\.dev\//);
});
