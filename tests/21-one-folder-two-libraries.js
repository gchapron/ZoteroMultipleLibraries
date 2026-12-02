// Smoke test: two libraries end up syncing files to the same WebDAV folder. Their
// files would mix, they would share one "lastsync" marker (so one library can
// skip changes of the other), and My Library's weekly clean-up of "orphaned"
// files deletes files it doesn't know, i.e. the other library's.
//
//   A. The check behind the settings page: the same folder however it is
//      written, My Library's folder, and a folder an extra library on My
//      Library's server uses are refused; other folders are fine.
//   B. The same folder arriving from another computer (shared settings skip
//      the settings page): that library's file sync stops with a message
//      naming the other library, and touches nothing on the server.
//   C. My Library later pointed at an extra library's folder (Zotero's own
//      settings, which the plugin doesn't see): My Library's clean-up leaves
//      the extra library's files alone, and the extra library stops syncing
//      files with a message saying why.
// Needs the WebDAV test server (tools/webdav-server.sh start) — run with
// tools/zml-exec.sh -f tests/21-one-folder-two-libraries.js
const ZML = Zotero.MultipleLibraries;
const NAMES = ["21 First", "21 Second", "21 On Main"];
const GIDS = [7658001, 7658002, 7658003];
const HOST = "127.0.0.1:8089";
const AUTH = "zml:zml-test-password@";
const DATA = PathUtils.join(PathUtils.parent(Zotero.DataDirectory.dir), "webdav", "data");
let out = {};

async function clean() {
	for (let l of ZML.Libraries.getAll().filter(l => NAMES.includes(l.name))) {
		await ZML.Libraries.erase(l);
	}
	for (let gid of GIDS) {
		let g = Zotero.Groups.get(gid);
		if (g) {
			await g.eraseTx();
		}
	}
	for (let d of ["s21-first", "s21-mylibrary"]) {
		await IOUtils.remove(PathUtils.join(DATA, d), { recursive: true, ignoreAbsent: true });
	}
}
async function mkcol(path) {
	await Zotero.HTTP.request("MKCOL", `http://${AUTH}${HOST}/${path}`, { successCodes: [201, 405], errorDelayMax: 0 });
}
async function linked(name, gid, fileSync) {
	let lib = await ZML.Libraries.create(name);
	await ZML.Libraries.linkToGroup(lib, gid);
	await ZML.Settings.update(lib.libraryID, (c) => {
		Object.assign(c.fileSync, { chosen: true, verified: false, useMain: false, scheme: "http", username: "zml" }, fileSync);
	});
	await ZML.Storage.setPassword(lib.libraryID, "zml", "zml-test-password");
	ZML.Storage.resetController(lib.libraryID);
	return lib;
}
async function addFile(libraryID, label) {
	let item = new Zotero.Item("book");
	item.libraryID = libraryID;
	item.setField("title", label);
	await item.saveTx();
	let tmp = PathUtils.join(PathUtils.tempDir, `zml21-${Zotero.Utilities.randomString(6)}.txt`);
	await IOUtils.writeUTF8(tmp, label);
	let att = await Zotero.Attachments.importFromFile({ file: tmp, libraryID, parentItemID: item.id });
	await IOUtils.remove(tmp);
	return att;
}
async function syncFiles(libraryID) {
	let errors = [];
	let opts = { libraryID, stopOnError: false, onError: e => errors.push(String(e)) };
	try {
		// inside the try, as in Zotero's sync runner
		opts.controller = Zotero.Sync.Runner.getStorageController("webdav", opts);
		if (!opts.controller.verified) {
			await opts.controller.checkServer();
		}
		await new Zotero.Sync.Storage.Engine(opts).start();
	}
	catch (e) {
		errors.push(String(e));
	}
	return errors;
}
async function onServer(folder) {
	let dir = PathUtils.join(DATA, ...folder.split("/"), "zotero");
	return (await IOUtils.exists(dir)) ? (await IOUtils.getChildren(dir)).map(p => PathUtils.filename(p)).sort() : [];
}

let prefsBefore = {};
for (let pref of ["sync.storage.protocol", "sync.storage.scheme", "sync.storage.url", "sync.storage.username", "lastWebDAVOrphanPurge"]) {
	prefsBefore[pref] = Zotero.Prefs.get(pref);
}
let userLibrary = Zotero.Libraries.userLibrary;
let lastSyncBefore = userLibrary.lastSync;
let mainController = null;
try {
	await clean();
	if (!Zotero.Users.getCurrentUserID()) {
		await Zotero.Users.setCurrentUserID(1);
	}
	Zotero.Prefs.set("sync.storage.protocol", "webdav");
	Zotero.Prefs.set("sync.storage.scheme", "http");
	Zotero.Prefs.set("sync.storage.url", HOST + "/s21-mylibrary/");
	Zotero.Prefs.set("sync.storage.username", "zml");
	mainController = Zotero.Sync.Runner.getStorageController("webdav");
	await mainController.setPassword("zml-test-password");
	for (let p of ["s21-mylibrary/", "s21-mylibrary/zotero/", "s21-first/", "s21-first/zotero/"]) {
		await mkcol(p);
	}

	let first = await linked(NAMES[0], GIDS[0], { mode: "webdav", url: HOST + "/s21-first/" });
	let onMain = await linked(NAMES[2], GIDS[2], { mode: "webdav", useMain: true });
	let second = await linked(NAMES[1], GIDS[1], { mode: "zotero" });

	// ---- A. the check behind the settings page
	let clash = url => {
		if (!ZML.Storage.folderClash) {
			return "no check";
		}
		let c = ZML.Storage.folderClash(second.libraryID, url);
		return c ? c.name : null;
	};
	let mainFolder = HOST + "/s21-mylibrary/ZoteroMultipleLibraries/" + GIDS[2];
	out.check = {
		same: clash(HOST + "/s21-first/"),
		noSlash: clash(HOST + "/s21-first"),
		withScheme: clash("HTTPS://" + HOST + "/s21-first//"),
		myLibrary: clash("http://" + HOST + "/s21-mylibrary"),
		onMainLibrary: clash(mainFolder + "/"),
		other: clash(HOST + "/s21-elsewhere/"),
		inside: clash(HOST + "/s21-first/zotero/"),
	};
	out.checkPass = out.check.same == NAMES[0] && out.check.noSlash == NAMES[0] && out.check.withScheme == NAMES[0]
		&& out.check.myLibrary == "My Library" && out.check.onMainLibrary == NAMES[2]
		&& out.check.other === null && out.check.inside === null;

	// ---- B. the same folder arrives from another computer
	let firstFile = await addFile(first.libraryID, "21 first library's file");
	out.firstSync = await syncFiles(first.libraryID);
	let before = await onServer("s21-first");
	await ZML.Shared.apply(second.libraryID, {
		version: ZML.Shared.VERSION, extraLibrary: true,
		fileSync: { mode: "webdav", useMain: false, scheme: "http", url: HOST + "/s21-first/", username: "zml" },
	});
	await addFile(second.libraryID, "21 second library's file");
	out.second = { errors: await syncFiles(second.libraryID), serverBefore: before, serverAfter: await onServer("s21-first") };
	out.secondPass = !out.firstSync.length && before.includes(firstFile.key + ".zip")
		&& out.second.errors.length == 1 && out.second.errors[0].includes(NAMES[0])
		&& JSON.stringify(out.second.serverAfter) == JSON.stringify(before);

	// ---- C. My Library later pointed at the first library's folder
	Zotero.Prefs.set("sync.storage.url", HOST + "/s21-first/");
	ZML.Storage.resetController(first.libraryID);
	Zotero.Sync.Runner.resetStorageController("webdav");
	mainController = Zotero.Sync.Runner.getStorageController("webdav");
	// The first library's files are older than a week before My Library's last sync
	for (let name of await onServer("s21-first")) {
		await IOUtils.setModificationTime(PathUtils.join(DATA, "s21-first", "zotero", name), Date.now() - 30 * 86400 * 1000);
	}
	await userLibrary.updateLastSyncTime();
	await userLibrary.saveTx();
	Zotero.Prefs.clear("lastWebDAVOrphanPurge");
	let purged = await mainController.purgeOrphanedStorageFiles();
	out.purge = { result: purged, serverAfter: await onServer("s21-first") };
	let firstAgain = await addFile(first.libraryID, "21 first library's second file");
	out.firstAfterMainMoved = await syncFiles(first.libraryID);
	out.purgePass = out.purge.serverAfter.includes(firstFile.key + ".zip") && out.purge.serverAfter.includes(firstFile.key + ".prop")
		&& out.firstAfterMainMoved.length == 1 && out.firstAfterMainMoved[0].includes("My Library")
		&& !(await onServer("s21-first")).includes(firstAgain.key + ".zip");

	out.pass = out.checkPass && out.secondPass && out.purgePass;
}
catch (e) {
	out.error = String(e) + "\n" + (e.stack || "").slice(0, 900);
}
finally {
	await clean();
	try {
		await mainController.setPassword("");
	}
	catch (e) {}
	for (let [pref, value] of Object.entries(prefsBefore)) {
		if (value === undefined) {
			Zotero.Prefs.clear(pref);
		}
		else {
			Zotero.Prefs.set(pref, value);
		}
	}
	Zotero.Sync.Runner.resetStorageController("webdav");
	if (lastSyncBefore) {
		userLibrary.lastSync = lastSyncBefore;
		await userLibrary.saveTx();
	}
}
return out;
