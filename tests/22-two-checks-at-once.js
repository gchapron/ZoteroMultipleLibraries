// Smoke test: two WebDAV checks of one library's folder at the same time.
// Linking a library starts a quiet check, and the Verify button or another
// quiet check can start a second one before it ends. Zotero's check uploads,
// reads back and deletes one test file, so two at once used to make one fail
// with FILE_MISSING_AFTER_UPLOAD. Needs the WebDAV test server
// (tools/webdav-server.sh start) — run with
// tools/zml-exec.sh -f tests/22-two-checks-at-once.js
const ZML = Zotero.MultipleLibraries;
const DAV = { scheme: "http", host: "127.0.0.1:8089", username: "zml", password: "zml-test-password" };
const GROUP_ID = 7654322;
const NAME = "22 Two Checks";
const ROUNDS = 5;
let out = {};

try {
	await Zotero.HTTP.request("OPTIONS", `${DAV.scheme}://${DAV.host}/`, { successCodes: [200, 401], errorDelayMax: 0 });
}
catch (e) {
	return { skipped: "WebDAV test server not running: tools/webdav-server.sh start" };
}
if (!Zotero.Users.getCurrentUserID()) {
	await Zotero.Users.setCurrentUserID(1);
}

let prefsBefore = {};
for (let pref of ["sync.storage.protocol", "sync.storage.scheme", "sync.storage.url", "sync.storage.username"]) {
	prefsBefore[pref] = Zotero.Prefs.get(pref);
}
Zotero.Prefs.set("sync.storage.protocol", "webdav");
Zotero.Prefs.set("sync.storage.scheme", DAV.scheme);
Zotero.Prefs.set("sync.storage.url", DAV.host + "/main22/");
Zotero.Prefs.set("sync.storage.username", DAV.username);
let Base = Zotero.Sync.Storage.Mode.WebDAV.prototype;
let origGetPassword = Base.getPassword;
Base.getPassword = async function () { return DAV.password; };

try {
	for (let l of ZML.Libraries.getAll().filter(l => l.name == NAME)) {
		await ZML.Libraries.erase(l);
	}
	let g = Zotero.Groups.get(GROUP_ID);
	if (g) {
		await g.eraseTx();
	}
	let authBase = `${DAV.scheme}://${encodeURIComponent(DAV.username)}:${encodeURIComponent(DAV.password)}@${DAV.host}`;
	await Zotero.HTTP.request("MKCOL", authBase + "/main22/", { successCodes: [201, 405], errorDelayMax: 0 });

	let lib = await ZML.Libraries.create(NAME);
	await ZML.Libraries.linkToGroup(lib, GROUP_ID);
	await ZML.Settings.update(lib.libraryID, (c) => {
		c.fileSync.mode = "webdav";
		c.fileSync.useMain = true;
	});

	// Each round: two checks on two controllers (as the quiet check and the
	// Verify button each make their own), started together
	let rounds = [];
	for (let i = 0; i < ROUNDS; i++) {
		ZML.Storage.resetController(lib.libraryID);
		let a = ZML.Storage.getController(lib.libraryID, {});
		ZML.Storage.resetController(lib.libraryID);
		let b = ZML.Storage.getController(lib.libraryID, {});
		let results = await Promise.allSettled([a.checkServer(), b.checkServer()]);
		rounds.push(results.map(r => r.status == "fulfilled" ? "ok" : String(r.reason && (r.reason.error || r.reason))));
	}
	out.rounds = rounds;
	out.noneRunningAfter = ZML.Storage._runningChecks.size == 0;
	out.pass = rounds.every(r => r.every(x => x == "ok")) && out.noneRunningAfter;

	await ZML.Libraries.erase(lib);
}
catch (e) {
	out.error = String(e) + "\n" + (e.stack || "").slice(0, 900);
}
finally {
	Base.getPassword = origGetPassword;
	for (let pref in prefsBefore) {
		if (prefsBefore[pref] === undefined || prefsBefore[pref] === null) {
			Zotero.Prefs.clear(pref);
		}
		else {
			Zotero.Prefs.set(pref, prefsBefore[pref]);
		}
	}
	let g = Zotero.Groups.get(GROUP_ID);
	if (g) {
		await g.eraseTx();
	}
}
return out;
