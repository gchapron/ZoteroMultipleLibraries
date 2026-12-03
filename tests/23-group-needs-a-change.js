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
let origVersions = ZML.Libraries._fetchGroupVersions;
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
	let pageRef = P;
	let page = () => ({
		status: $("zml-sync-status").textContent,
		warning: $("zml-sync-status").classList.contains("zml-warning"),
		settingsButton: shown("zml-group-settings"),
		makeButton: shown("zml-open-groups"),
		groupID: P._problemGroupID,
	});

	// A. The group made on zotero.org is public (as "Public, open membership",
	// which also has file editing off): the page says so by itself
	setInfo(IDS[0], "PublicOpen", "none");
	let g = new Zotero.Group({ groupID: IDS[0], name: "Made public", description: "", version: 2, editable: true, filesEditable: false });
	await g.saveTx();
	out.publicByItself = await waitFor(() => /is public/.test($("zml-sync-status").textContent), 8000);
	let problem = await ZML.Libraries.getPendingProblem(lib);
	out.public = { problem: problem && problem.problem, page: page(), pending: ZML.Libraries.isLinkPending(lib) };

	// B. Made private, but file editing is still off (the change is noticed
	// through the group's version, which empties what was known)
	setInfo(IDS[0], "Private", "none");
	ZML.Libraries._groupInfoCache.clear();
	problem = await ZML.Libraries.getPendingProblem(lib);
	await P._recheck();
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
	ZML.Libraries._fetchGroupVersions = async () => {
		calls.versions++;
		// Slow, so that the two calls below overlap
		await Zotero.Promise.delay(300);
		return remote;
	};
	runner.sync = async () => {
		calls.sync++;
	};
	out.recheck = { unchanged: await ZML.Libraries.recheckPending(), syncsUnchanged: calls.sync };
	remote[IDS[0]] = 3;
	out.recheck.changed = await ZML.Libraries.recheckPending();
	out.recheck.syncsChanged = calls.sync;
	// Two at once share one look and one sync
	remote[IDS[0]] = 4;
	let before = { ...calls };
	let both = await Promise.all([ZML.Libraries.recheckPending(), ZML.Libraries.recheckPending()]);
	out.overlap = { results: both, versions: calls.versions - before.versions, syncs: calls.sync - before.sync };
	remote[IDS[0]] = 3;

	// F. zotero.org misbehaving, against a real local socket standing in for
	// it: no answer at all, a server error, too busy, and nothing listening.
	// Each is one try that ends in an error, never a wait of minutes.
	let conns = 0;
	let mode = "hang";
	let held = [];
	let server = Cc["@mozilla.org/network/server-socket;1"].createInstance(Ci.nsIServerSocket);
	server.init(-1, true, -1);
	server.asyncListen({
		onSocketAccepted(sock, transport) {
			conns++;
			held.push(transport);
			if (mode == "hang") {
				return;
			}
			// Read the request first, then answer, as a server does
			let input = transport.openInputStream(0, 0, 0).QueryInterface(Ci.nsIAsyncInputStream);
			input.asyncWait({
				onInputStreamReady(s) {
					try {
						let reader = Cc["@mozilla.org/scriptableinputstream;1"].createInstance(Ci.nsIScriptableInputStream);
						reader.init(s);
						reader.read(s.available());
					}
					catch (e) {}
					let status = mode == "500" ? "500 Internal Server Error" : "503 Service Unavailable\r\nRetry-After: 30";
					let text = `HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`;
					let stream = transport.openOutputStream(0, 0, 0);
					stream.write(text, text.length);
					stream.close();
				},
			}, 0, 0, Services.tm.mainThread);
		},
		onStopListening() {},
	});
	let apiURLBefore = Zotero.Prefs.get("api.url");
	let timeoutBefore = ZML.Libraries.API_TIMEOUT_MS;
	let tryOnce = async (m, url) => {
		mode = m;
		conns = 0;
		Zotero.Prefs.set("api.url", url);
		let t0 = Date.now();
		let error = null;
		try {
			await ZML.Libraries._apiGet("groups/1");
		}
		catch (e) {
			error = e.name || String(e);
		}
		return { error, ms: Date.now() - t0, tries: conns };
	};
	try {
		ZML.Libraries.API_TIMEOUT_MS = 1500;
		let here = `http://127.0.0.1:${server.port}/`;
		out.misbehaving = {
			noAnswer: await tryOnce("hang", here),
			serverError: await tryOnce("500", here),
			tooBusy: await tryOnce("503", here),
		};
		server.close();
		out.misbehaving.nothingListening = await tryOnce("none", here);
	}
	finally {
		ZML.Libraries.API_TIMEOUT_MS = timeoutBefore;
		if (apiURLBefore) {
			Zotero.Prefs.set("api.url", apiURLBefore);
		}
		else {
			Zotero.Prefs.clear("api.url");
		}
		for (let t of held) {
			t.close(Cr.NS_OK);
		}
		try {
			server.close();
		}
		catch (e) {}
	}

	// G. The page backs off while zotero.org can't be reached (twice as long
	// each time, five minutes at most) and returns to half a minute after
	// the next answer
	let realRecheck = ZML.Libraries.recheckPending;
	let failing = true;
	ZML.Libraries.recheckPending = async () => {
		if (failing) {
			throw new Error("offline (test)");
		}
		return false;
	};
	let delays = [];
	try {
		for (let i = 0; i < 5; i++) {
			await P._recheck();
			delays.push(P._recheckDelay / 1000);
		}
		failing = false;
		await P._recheck();
		delays.push(P._recheckDelay / 1000);
	}
	finally {
		ZML.Libraries.recheckPending = realRecheck;
	}
	out.backoff = { delays, timerSet: !!P._recheckTimer, pageStillSays: page().status };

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

	// H. Closing the settings window lets go of the page, its timer with it:
	// nothing of it is kept alive by the plugin
	let listenersBefore = ZML.Libraries._linkListeners.size;
	prefWin.close();
	prefWin = null;
	P = null;
	await Zotero.Promise.delay(500);
	Cu.forceGC();
	Cu.forceCC();
	await Zotero.Promise.delay(200);
	out.closed = { pageGone: Cu.isDeadWrapper(pageRef), listenersBefore, listenersAfter: ZML.Libraries._linkListeners.size };

	let m = out.misbehaving;
	let quickFail = r => r.error && r.tries <= 1 && r.ms < 5000;
	out.pass = out.publicByItself && out.public.problem == "public" && out.public.pending
		&& /is public/.test(out.public.page.status) && out.public.page.warning
		&& out.public.page.settingsButton && !out.public.page.makeButton && out.public.page.groupID == IDS[0]
		&& out.filesOff.problem == "files-off" && /file editing off/.test(out.filesOff.page.status)
		&& out.filesOff.page.settingsButton
		&& out.twoGroups === null
		&& out.recheck.unchanged === false && out.recheck.syncsUnchanged == 0
		&& out.recheck.changed === true && out.recheck.syncsChanged == 1
		&& out.linked && linkedLib.groupID == IDS[0]
		&& out.fixed.status.startsWith("✓") && !out.fixed.warning && !out.fixed.settingsButton
		&& out.afterLink.recheck === false && out.afterLink.versionsAsked == 3
		&& out.overlap.results.join() == "true,true" && out.overlap.versions == 1 && out.overlap.syncs == 1
		&& quickFail(m.noAnswer) && m.noAnswer.tries == 1 && m.noAnswer.ms >= 1400
		&& quickFail(m.serverError) && m.serverError.tries == 1
		&& quickFail(m.tooBusy) && m.tooBusy.tries == 1
		&& quickFail(m.nothingListening) && m.nothingListening.tries == 0
		&& out.backoff.delays.join() == "60,120,240,300,300,30" && out.backoff.timerSet
		&& out.closed.pageGone && out.closed.listenersAfter == out.closed.listenersBefore - 1;
}
catch (e) {
	out.error = String(e) + "\n" + e.stack;
}
finally {
	ZML.Libraries._fetchGroupInfo = origFetch;
	ZML.Libraries._fetchGroupVersions = origVersions;
	runner.sync = orig.sync;
	runner.getAPIClient = orig.getAPIClient;
	local.getAPIKey = orig.getAPIKey;
	if (prefWin) {
		prefWin.close();
	}
	await clean();
}
return out;
