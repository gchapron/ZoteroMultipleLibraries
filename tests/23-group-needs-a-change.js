// Smoke test: the new group arrives but is public, or has file editing off.
// The settings page says which, with a button to the group's settings on
// zotero.org, and links by itself once it's changed. While waiting, the page
// asks zotero.org every half minute and syncs only when a group changed.
// Run with tools/zml-exec.sh -f tests/23-group-needs-a-change.js
const ZML = Zotero.MultipleLibraries;
const NAME = "23 Group Needs a Change";
const IDS = [7654381, 7654382];
let out = {};

async function clean() {
	for (let l of ZML.Libraries.getAll().filter(l => l.name == NAME)) {
		await ZML.Libraries.erase(l);
	}
	for (let id of IDS) {
		let g = Zotero.Groups.get(id);
		if (g) {
			await g.eraseTx();
		}
	}
}
let waitFor = async (fn, ms) => {
	for (let t = 0; t < ms; t += 100) {
		if (await fn()) {
			return true;
		}
		await Zotero.Promise.delay(100);
	}
	return !!(await fn());
};

// zotero.org's answer about each group, as a stand-in
let me = () => Zotero.Users.getCurrentUserID();
const INFO = {};
let setInfo = (id, type, fileEditing) => {
	INFO[id] = {
		data: { owner: me(), type, libraryEditing: "members", fileEditing },
		meta: { numItems: 0, created: new Date().toISOString() },
	};
};
let origFetch = ZML.Libraries._fetchGroupInfo;
ZML.Libraries._fetchGroupInfo = async id => INFO[id] || null;
if (!me()) {
	await Zotero.Users.setCurrentUserID(1);
}

let runner = Zotero.Sync.Runner;
let local = Zotero.Sync.Data.Local;
let orig = { sync: runner.sync, getAPIClient: runner.getAPIClient, getAPIKey: local.getAPIKey };
let prefWin = null;
try {
	await clean();
	let lib = await ZML.Libraries.create(NAME);
	await ZML.Libraries.requestLink(lib);

	ZML.UI.openSettings(window, lib);
	for (let i = 0; i < 100 && !prefWin; i++) {
		await Zotero.Promise.delay(100);
		prefWin = Services.wm.getMostRecentWindow("zotero:pref");
	}
	let doc = prefWin.document;
	let $ = id => doc.getElementById(id);
	let shown = id => {
		for (let el = $(id); el && el != doc.documentElement; el = el.parentElement) {
			if (el.hidden) {
				return false;
			}
		}
		return true;
	};
	await waitFor(() => prefWin.ZoteroMultipleLibrariesPrefs && prefWin.ZoteroMultipleLibrariesPrefs._libraryID == lib.libraryID, 10000);
	let P = prefWin.ZoteroMultipleLibrariesPrefs;
	let page = () => ({
		status: $("zml-sync-status").textContent,
		warning: $("zml-sync-status").classList.contains("zml-warning"),
		settingsButton: shown("zml-group-settings"),
		makeButton: shown("zml-open-groups"),
		groupID: P._problemGroupID,
	});

	// A. The group made on zotero.org is public (as "Public, open membership",
	// which also has file editing off)
	setInfo(IDS[0], "PublicOpen", "none");
	let g = new Zotero.Group({ groupID: IDS[0], name: "Made public", description: "", version: 2, editable: true, filesEditable: false });
	await g.saveTx();
	await Zotero.Promise.delay(1500);
	let problem = await ZML.Libraries.getPendingProblem(lib);
	await P.render();
	out.public = { problem: problem && problem.problem, page: page(), pending: ZML.Libraries.isLinkPending(lib) };

	// B. Made private, but file editing is still off
	setInfo(IDS[0], "Private", "none");
	problem = await ZML.Libraries.getPendingProblem(lib);
	await P.render();
	out.filesOff = { problem: problem && problem.problem, page: page() };

	// C. Two new groups: no guessing which, no message
	setInfo(IDS[1], "PublicOpen", "none");
	let g2 = new Zotero.Group({ groupID: IDS[1], name: "Another", description: "", version: 2, editable: true, filesEditable: false });
	await g2.saveTx();
	out.twoGroups = await ZML.Libraries.getPendingProblem(lib);
	await g2.eraseTx();

	// D. Asking zotero.org while waiting: no sync when nothing changed, one
	// sync when a group did, and no asking once nothing waits
	let calls = { versions: 0, sync: 0 };
	let remote = { [IDS[0]]: 2 };
	local.getAPIKey = async () => "test-key";
	runner.getAPIClient = () => ({ getGroupVersions: async () => (calls.versions++, remote) });
	runner.sync = async () => {
		calls.sync++;
	};
	out.recheck = { unchanged: await ZML.Libraries.recheckPending(), syncsUnchanged: calls.sync };
	remote[IDS[0]] = 3;
	out.recheck.changed = await ZML.Libraries.recheckPending();
	out.recheck.syncsChanged = calls.sync;

	// E. File editing set to Group Members: the next sync brings the change
	// and the library links by itself; the page shows it synced
	setInfo(IDS[0], "Private", "members");
	g = Zotero.Groups.get(IDS[0]);
	g.filesEditable = true;
	g.version = 3;
	await g.saveTx();
	out.linked = await waitFor(() => ZML.Libraries.isLinkedLibrary(Zotero.Libraries.get(lib.libraryID)), 8000);
	await waitFor(() => $("zml-sync-status").textContent.startsWith("✓"), 5000);
	out.fixed = page();
	let linkedLib = Zotero.Libraries.get(lib.libraryID);
	out.afterLink = { recheck: await ZML.Libraries.recheckPending(), versionsAsked: calls.versions };

	out.pass = out.public.problem == "public" && out.public.pending
		&& /is public/.test(out.public.page.status) && out.public.page.warning
		&& out.public.page.settingsButton && !out.public.page.makeButton && out.public.page.groupID == IDS[0]
		&& out.filesOff.problem == "files-off" && /file editing off/.test(out.filesOff.page.status)
		&& out.filesOff.page.settingsButton
		&& out.twoGroups === null
		&& out.recheck.unchanged === false && out.recheck.syncsUnchanged == 0
		&& out.recheck.changed === true && out.recheck.syncsChanged == 1
		&& out.linked && linkedLib.groupID == IDS[0]
		&& out.fixed.status.startsWith("✓") && !out.fixed.warning && !out.fixed.settingsButton
		&& out.afterLink.recheck === false && out.afterLink.versionsAsked == 2;
}
catch (e) {
	out.error = String(e) + "\n" + e.stack;
}
finally {
	ZML.Libraries._fetchGroupInfo = origFetch;
	runner.sync = orig.sync;
	runner.getAPIClient = orig.getAPIClient;
	local.getAPIKey = orig.getAPIKey;
	if (prefWin) {
		prefWin.close();
	}
	await clean();
}
return out;
