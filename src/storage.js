/* global Zotero, Services, Components, setTimeout, clearTimeout, ZoteroMultipleLibraries */
/*
 * Per-library file syncing.
 *
 * Zotero decides how a library's attachment files are synced in
 * Zotero.Sync.Storage.Local.getModeForLibrary(): WebDAV or Zotero storage for
 * My Library (one global setting), always Zotero storage for groups. The sync
 * runner then keeps one controller per mode, configured from the global
 * WebDAV preferences.
 *
 * For a linked library the plugin reports mode 'webdav' (so the sync engine
 * publishes the files' md5/mtime, exactly as for a WebDAV-synced My Library)
 * and hands the runner a controller of its own: a subclass of Zotero's WebDAV
 * controller whose URL, username, "verified" flag, and password come from this
 * library's settings and from a login-manager entry under the library's own
 * realm. Zotero's own WebDAV preferences and credentials are never read or
 * written.
 */

ZoteroMultipleLibraries.Storage = {
	MODES: ["zotero", "webdav", "none"],
	LOGIN_HOST: "chrome://zotero",
	// Subfolder of My Library's WebDAV folder holding extra libraries that reuse
	// its server: <main URL>/ZoteroMultipleLibraries/<groupID>/zotero/
	MAIN_SUBFOLDER: "ZoteroMultipleLibraries",

	LibraryWebDAV: null,
	_classes: new Map(), // libraryID -> constructor
	_controllers: new Map(), // libraryID -> controller instance

	init() {
		const ZML = ZoteroMultipleLibraries;
		const Patches = ZML.Util.Patches;
		const Local = Zotero.Sync.Storage.Local;

		this.LibraryWebDAV = this._defineClass();

		Patches.wrap(Local, "getModeForLibrary", original => function (libraryID) {
			if (ZML.Storage.isWebDAVLibrary(libraryID)) {
				return "webdav";
			}
			return original.call(this, libraryID);
		});

		Patches.wrap(Local, "getEnabledForLibrary", original => function (libraryID) {
			let mode = ZML.Storage.getFileSyncMode(libraryID);
			if (mode === null) {
				return original.call(this, libraryID);
			}
			if (mode == "none" || mode == "unset") {
				return false;
			}
			// "zotero" or "webdav": the per-library choice is authoritative. In
			// particular, an extra library's files sync through Zotero storage even
			// when Zotero's Sync preference for group files is off. Zotero's own
			// rule still applies: no file syncing before the account has synced once.
			return !!Zotero.Users.getCurrentUserID();
		});

		Patches.wrap(Local, "getClassForLibrary", original => function (libraryID) {
			if (ZML.Storage.isWebDAVLibrary(libraryID)) {
				return ZML.Storage.getClass(libraryID);
			}
			return original.call(this, libraryID);
		});

		// Extra libraries are the user's own: their files are fetched when My
		// Library's are, not by the setting for group libraries (whose menu
		// Zotero disables when group file syncing is off)
		Patches.wrap(Local, "_getDownloadPrefFromLibrary", original => function (libraryID) {
			if (ZML.Libraries.isManagedLibrary(libraryID)) {
				return "sync.storage.downloadMode.personal";
			}
			return original.call(this, libraryID);
		});

		// When a group's "file editing" is turned off on zotero.org, Zotero
		// offers to delete the local files still waiting for upload. Files
		// kept on WebDAV (or not synced at all) are not zotero.org's to
		// manage: never make that offer for them.
		if (Zotero.Sync && Zotero.Sync.Data && Zotero.Sync.Data.Local) {
			Patches.wrap(Zotero.Sync.Data.Local, "checkLibraryForAccess", original => function (win, libraryID, editable, filesEditable) {
				let mode = ZML.Storage.getFileSyncMode(libraryID);
				if (mode !== null && mode != "zotero") {
					filesEditable = true;
				}
				return original.call(this, win, libraryID, editable, filesEditable);
			});
		}

		// My Library's WebDAV server, folder or username changed
		this._prefObservers = [];
		for (let pref of ["sync.storage.scheme", "sync.storage.url", "sync.storage.username"]) {
			this._prefObservers.push(Zotero.Prefs.registerObserver(pref, () => this.scheduleMainLocationCheck()));
		}

		if (Zotero.Sync && Zotero.Sync.Runner) {
			// Zotero drops its own WebDAV controller whenever My Library's WebDAV
			// settings change, the password included; controllers of libraries
			// sharing that server hold the old address and credentials
			Patches.wrap(Zotero.Sync.Runner, "resetStorageController", original => function (mode) {
				if (mode == "webdav") {
					for (let libraryID of [...ZML.Storage._controllers.keys()]) {
						if (ZML.Settings.get(libraryID).fileSync.useMain) {
							ZML.Storage.resetController(libraryID);
						}
					}
				}
				return original.call(this, mode);
			});

			// Called from the runner's file-sync loop with options.libraryID set
			Patches.wrap(Zotero.Sync.Runner, "getStorageController", original => function (mode, options) {
				let libraryID = options && options.libraryID;
				if (libraryID && ZML.Storage.isWebDAVLibrary(libraryID)) {
					return ZML.Storage.getController(libraryID, options);
				}
				return original.call(this, mode, options);
			});
		}
	},

	uninit() {
		for (let id of this._prefObservers || []) {
			Zotero.Prefs.unregisterObserver(id);
		}
		this._prefObservers = [];
		if (this._mainLocationTimer) {
			clearTimeout(this._mainLocationTimer);
			this._mainLocationTimer = null;
		}
		this._classes.clear();
		this._controllers.clear();
	},

	_prefObservers: [],
	_mainLocationTimer: null,

	/**
	 * Where My Library's WebDAV files are, as far as libraries sharing that
	 * server are concerned (their folders sit next to My Library's)
	 */
	mainLocation() {
		return [
			Zotero.Prefs.get("sync.storage.scheme") || "",
			Zotero.Prefs.get("sync.storage.username") || "",
			(Zotero.Prefs.get("sync.storage.url") || "").trim()
				.replace(/(^https?:\/\/|^:?\/\/|\/zotero\/?$|\/$)/g, ""),
		].join("|");
	},

	scheduleMainLocationCheck(delay = 1000) {
		if (this._mainLocationTimer) {
			clearTimeout(this._mainLocationTimer);
		}
		// Zotero's Sync pane tidies the URL just after it changes: wait for that
		this._mainLocationTimer = setTimeout(() => {
			this._mainLocationTimer = null;
			this.checkMainLocation().catch(e => ZoteroMultipleLibraries.Util.error(e));
		}, delay);
	},

	/**
	 * After My Library's WebDAV server, folder or username changed, libraries
	 * sharing that server have to be checked again (which makes their folders
	 * in the new place) and their files uploaded there, as Zotero does for My
	 * Library itself. Without this they would keep writing to the old place
	 * until restart and then fail, with the files already synced never
	 * uploaded to the new one.
	 */
	async checkMainLocation() {
		const ZML = ZoteroMultipleLibraries;
		let current = this.mainLocation();
		let moved = [];
		for (let library of ZML.Libraries.getAll()) {
			let libraryID = library.libraryID;
			let fs = ZML.Settings.get(libraryID).fileSync;
			if (fs.mode != "webdav" || !fs.useMain) {
				continue;
			}
			if (!fs.mainLocation) {
				// Checked before this was recorded: take the current place as that
				if (fs.verified) {
					await ZML.Settings.update(libraryID, (c) => {
						c.fileSync.mainLocation = current;
					});
				}
				continue;
			}
			if (fs.mainLocation == current) {
				continue;
			}
			ZML.Util.log(`My Library's WebDAV location changed: library ${libraryID} will be checked and uploaded again`);
			this.resetController(libraryID);
			try {
				await Zotero.Sync.Storage.Local.resetAllSyncStates(libraryID);
			}
			catch (e) {
				ZML.Util.error(e);
			}
			await ZML.Settings.update(libraryID, (c) => {
				c.fileSync.verified = false;
				c.fileSync.mainLocation = "";
			});
			moved.push(libraryID);
		}
		return moved;
	},

	/**
	 * @return {String|null} - 'none', 'zotero', or 'webdav' for a managed library;
	 *     null for any other library (Zotero's own rules apply)
	 */
	getFileSyncMode(libraryID) {
		const Libraries = ZoteroMultipleLibraries.Libraries;
		if (Libraries.isLocalLibrary(libraryID)) {
			// Never synced, so never any file syncing either
			return "none";
		}
		if (Libraries.isLinkedLibrary(libraryID)) {
			let mode = ZoteroMultipleLibraries.Settings.get(libraryID).fileSync.mode;
			if (mode == "unset") {
				// No deliberate choice made yet on this computer: nothing is synced
				return "unset";
			}
			return this.MODES.includes(mode) ? mode : "zotero";
		}
		return null;
	},

	isWebDAVLibrary(libraryID) {
		return this.getFileSyncMode(libraryID) == "webdav";
	},

	/**
	 * Verify a WebDAV library's server without any dialog, if the credentials
	 * are at hand (e.g., after settings arrived from another computer). Zotero
	 * skips an unverified WebDAV server, including for on-demand downloads.
	 */
	async verifyQuietly(libraryID) {
		const ZML = ZoteroMultipleLibraries;
		if (!this.isWebDAVLibrary(libraryID) || !Zotero.Users.getCurrentUserID()) {
			return false;
		}
		let config = ZML.Settings.get(libraryID).fileSync;
		if (config.verified) {
			return true;
		}
		if (config.useMain) {
			if (!this.mainWebDAVAvailable()) {
				return false;
			}
		}
		else if (!config.url || !config.username || !(await this.getPassword(libraryID))) {
			return false;
		}
		try {
			this.resetController(libraryID);
			let controller = this.getController(libraryID, {});
			await controller.checkServer();
			ZML.Util.log(`WebDAV server verified for library ${libraryID}`);
			return true;
		}
		catch (e) {
			ZML.Util.log(`quiet WebDAV verification failed for library ${libraryID}: ${e}`);
			return false;
		}
	},

	_quietVerificationTimer: null,

	/**
	 * Shortly after startup, verify any WebDAV library not yet verified here
	 */
	scheduleQuietVerification(delay = 20000) {
		this.cancelQuietVerification();
		this._quietVerificationTimer = setTimeout(() => {
			this._quietVerificationTimer = null;
			(async () => {
				for (let library of ZoteroMultipleLibraries.Libraries.getAll()) {
					await this.verifyQuietly(library.libraryID);
				}
			})().catch(e => ZoteroMultipleLibraries.Util.error(e));
		}, delay);
	},

	cancelQuietVerification() {
		if (this._quietVerificationTimer) {
			clearTimeout(this._quietVerificationTimer);
			this._quietVerificationTimer = null;
		}
	},

	/**
	 * Whether My Library syncs its files to a WebDAV server that extra
	 * libraries could reuse (URL and username set; the password is asked from
	 * Zotero's own WebDAV code at sync time and never copied)
	 */
	mainWebDAVAvailable() {
		return Zotero.Prefs.get("sync.storage.protocol") == "webdav"
			&& !!Zotero.Prefs.get("sync.storage.url")
			&& !!Zotero.Prefs.get("sync.storage.username");
	},

	/**
	 * A library's file syncing as it is or, for a library that does not sync
	 * yet and whose owner has not chosen, as it will be once it does: My
	 * Library's WebDAV server if it has one (in a folder of its own), else
	 * Zotero storage
	 *
	 * @return {Object} - A copy of the library's fileSync settings
	 */
	getPlannedFileSync(libraryID) {
		const ZML = ZoteroMultipleLibraries;
		let fs = Object.assign({}, ZML.Settings.get(libraryID).fileSync);
		if (!fs.chosen && ZML.Libraries.isLocalLibrary(libraryID)
				&& fs.mode == "zotero" && !fs.useMain && !fs.url && this.mainWebDAVAvailable()) {
			fs.mode = "webdav";
			fs.useMain = true;
			fs.verified = false;
		}
		return fs;
	},

	_mainParentURL(libraryID) {
		let url = (Zotero.Prefs.get("sync.storage.url") || "").trim().replace(/\/+$/, "");
		let library = Zotero.Libraries.get(libraryID);
		if (!url || !library) {
			return null;
		}
		return url + "/" + this.MAIN_SUBFOLDER + "/" + library.groupID + "/";
	},

	/**
	 * The folder a library's files go to, without credentials, for display
	 *
	 * @return {String|null}
	 */
	getDisplayRootURL(libraryID) {
		let config = ZoteroMultipleLibraries.Settings.get(libraryID).fileSync;
		if (config.useMain) {
			if (!this.mainWebDAVAvailable()) {
				return null;
			}
			let scheme = Zotero.Prefs.get("sync.storage.scheme") || "https";
			return scheme + "://" + this._mainParentURL(libraryID) + "zotero/";
		}
		if (!config.url) {
			return null;
		}
		let url = config.url.replace(/\/+$/, "");
		return (config.scheme || "https") + "://" + url + "/zotero/";
	},

	/**
	 * Constructor bound to one library, usable like Zotero.Sync.Storage.Mode.WebDAV
	 */
	getClass(libraryID) {
		let cls = this._classes.get(libraryID);
		if (!cls) {
			let LibraryWebDAV = this.LibraryWebDAV;
			cls = function (options) {
				LibraryWebDAV.call(this, options, libraryID);
			};
			cls.prototype = LibraryWebDAV.prototype;
			this._classes.set(libraryID, cls);
		}
		return cls;
	},

	getController(libraryID, options) {
		let controller = this._controllers.get(libraryID);
		if (!controller) {
			let Cls = this.getClass(libraryID);
			controller = new Cls(options || {});
			this._controllers.set(libraryID, controller);
		}
		return controller;
	},

	/**
	 * Drop the cached controller after settings changed
	 */
	resetController(libraryID) {
		let controller = this._controllers.get(libraryID);
		if (controller) {
			try {
				controller.clearCachedCredentials();
			}
			catch (e) {}
			this._controllers.delete(libraryID);
		}
	},

	//
	// Credentials: one login-manager entry per library, under a realm of our own
	//
	loginRealm(libraryID) {
		return "ZoteroMultipleLibraries WebDAV L" + libraryID;
	},

	async getPassword(libraryID) {
		let logins = await Services.logins.searchLoginsAsync({
			origin: this.LOGIN_HOST,
			httpRealm: this.loginRealm(libraryID),
		});
		// Library IDs are reused when the data directory is replaced: a login
		// left by another library that had this ID must not be sent to this
		// library's server
		let username = ZoteroMultipleLibraries.Settings.get(libraryID).fileSync.username || "";
		let login = logins.find(l => !l.username || !username || l.username == username);
		return login ? login.password : "";
	},

	async setPassword(libraryID, username, password) {
		await this.removePassword(libraryID);
		if (!password) {
			return;
		}
		let nsLoginInfo = new Components.Constructor(
			"@mozilla.org/login-manager/loginInfo;1", Components.interfaces.nsILoginInfo, "init"
		);
		let loginInfo = new nsLoginInfo(
			this.LOGIN_HOST, null, this.loginRealm(libraryID), username || "", password, "", ""
		);
		await Services.logins.addLoginAsync(loginInfo);
	},

	async removePassword(libraryID) {
		let logins = await Services.logins.searchLoginsAsync({
			origin: this.LOGIN_HOST,
			httpRealm: this.loginRealm(libraryID),
		});
		for (let login of logins) {
			Services.logins.removeLogin(login);
		}
	},

	/**
	 * Subclass of Zotero's WebDAV controller reading everything from one library's
	 * settings instead of the global preferences
	 */
	// Folder URL -> the WebDAV check running there (see checkServer below)
	_runningChecks: new Map(),

	_defineClass() {
		const ZML = ZoteroMultipleLibraries;
		const Base = Zotero.Sync.Storage.Mode.WebDAV;

		function LibraryWebDAV(options, libraryID) {
			Base.call(this, options || {});
			this.libraryID = libraryID;
			// Used by inherited code paths that look at these; our own password
			// methods below use ZML.Storage.loginRealm()
			this._loginManagerRealm = ZML.Storage.loginRealm(libraryID);
			this._loginManagerRealmLegacy = this._loginManagerRealm + " (unused)";
		}

		LibraryWebDAV.prototype = Object.create(Base.prototype);
		Object.defineProperties(LibraryWebDAV.prototype, {
			constructor: { value: LibraryWebDAV },

			name: {
				get() {
					let library = Zotero.Libraries.get(this.libraryID);
					return "WebDAV" + (library ? ` (${library.name})` : "");
				},
			},

			verified: {
				get() {
					return !!ZML.Settings.get(this.libraryID).fileSync.verified;
				},
				set(val) {
					ZML.Settings.updateSync(this.libraryID, (c) => {
						c.fileSync.verified = !!val;
						if (val && c.fileSync.useMain) {
							c.fileSync.mainLocation = ZML.Storage.mainLocation();
						}
					});
				},
			},

			username: {
				get() {
					if (this.usesMain) {
						return Zotero.Prefs.get("sync.storage.username") || "";
					}
					return ZML.Settings.get(this.libraryID).fileSync.username || "";
				},
			},

			usesMain: {
				get() {
					return !!ZML.Settings.get(this.libraryID).fileSync.useMain;
				},
			},
		});

		LibraryWebDAV.prototype.getPassword = async function () {
			if (this.usesMain) {
				// Zotero's own WebDAV code owns that password (and its encryption);
				// ask it at sync time rather than keeping a copy
				return Zotero.Sync.Runner.getStorageController("webdav").getPassword();
			}
			return ZML.Storage.getPassword(this.libraryID);
		};

		LibraryWebDAV.prototype.setPassword = async function (username, password) {
			this._basicAuthHeader = false;
			this._digestParams = null;
			await ZML.Storage.setPassword(this.libraryID, username, password);
		};

		// Same as Zotero's _init(), with the library's settings instead of prefs
		LibraryWebDAV.prototype._init = async function () {
			if (this._rootURI) {
				return;
			}
			this._rootURI = false;
			this._parentURI = false;

			let { scheme, url } = ZML.Settings.get(this.libraryID).fileSync;
			if (this.usesMain) {
				scheme = Zotero.Prefs.get("sync.storage.scheme");
				url = ZML.Storage._mainParentURL(this.libraryID);
			}
			if (scheme != "http" && scheme != "https") {
				throw new Error("Invalid WebDAV scheme '" + scheme + "'");
			}
			if (!url) {
				throw new this.VerificationError("NO_URL");
			}
			let username = this.username;
			let password = await this.getPassword();
			if (!username) {
				throw new this.VerificationError("NO_USERNAME");
			}
			if (!password) {
				throw new this.VerificationError("NO_PASSWORD");
			}

			let spec = scheme + "://"
				+ encodeURIComponent(username) + ":" + encodeURIComponent(password) + "@"
				+ url + (url.endsWith("/") ? "" : "/");
			try {
				this._parentURI = Services.io.newURI(spec);
			}
			catch (e) {
				if (e.message && e.message.includes("NS_ERROR_MALFORMED_URI")) {
					let displayURL = scheme + "://" + url + (url.endsWith("/") ? "" : "/");
					throw new this.VerificationError("INVALID_URL", displayURL);
				}
				throw e;
			}
			this._rootURI = Services.io.newURI(spec + "zotero/");
			Zotero.HTTP.CookieBlocker.addURL(this._rootURI.spec);
		};

		// Zotero's purge of "orphaned" server files assumes the folder belongs to
		// My Library: it looks every file up in My Library, finds none of this
		// library's items there, and deletes files more than a week older than
		// My Library's last sync, i.e. this library's own files, while they
		// still count as synced here. Never run it for an extra library. Files
		// of deleted items are still removed (Zotero's purgeDeletedStorageFiles
		// is per library); only leftovers of interrupted uploads stay behind.
		LibraryWebDAV.prototype.purgeOrphanedStorageFiles = async function () {
			return false;
		};

		// When reusing My Library's server, the library's folders are ours to
		// create (the user never typed that path), so create them before Zotero's
		// usual checks; for a custom URL keep Zotero's behaviour (ask first)
		LibraryWebDAV.prototype.checkServer = async function (options = {}) {
			// Zotero's check uploads, reads back and deletes one test file in
			// the folder. Two checks of one folder at once (the quiet check
			// started when a library is linked, and the Verify button) delete
			// each other's file and one fails with FILE_MISSING_AFTER_UPLOAD,
			// so checks of the same folder take turns
			await this._init();
			let key = this.rootURI.spec.toLowerCase();
			let running = ZML.Storage._runningChecks;
			let previous = running.get(key) || Promise.resolve();
			let mine = previous.catch(() => {}).then(() => this._checkServerNow(options));
			running.set(key, mine);
			try {
				return await mine;
			}
			finally {
				if (running.get(key) === mine) {
					running.delete(key);
				}
			}
		};

		LibraryWebDAV.prototype._checkServerNow = async function (options) {
			if (this.usesMain) {
				await this._init();
				let io = Services.io;
				let parent = this.parentURI.spec; // …/ZoteroMultipleLibraries/<groupID>/
				let base = parent.replace(/[^/]+\/$/, ""); // …/ZoteroMultipleLibraries/
				for (let spec of [base, parent, this.rootURI.spec]) {
					try {
						await Zotero.HTTP.request("MKCOL", io.newURI(spec), {
							// 201 created; 405 (Apache), 301/302 or 409 on servers where it
							// already exists one way or another
							successCodes: [201, 301, 302, 405, 409],
							errorDelayMax: 0,
						});
					}
					catch (e) {
						// Let Zotero's own verification report the problem
						Zotero.debug("ZoteroMultipleLibraries: MKCOL failed for " + Zotero.HTTP.getDisplayURI(io.newURI(spec), true).spec + ": " + e);
						break;
					}
				}
			}
			return Base.prototype.checkServer.call(this, options);
		};

		// Zotero's handler writes the global "verified" pref in one branch; keep
		// that away from the user's own WebDAV settings
		LibraryWebDAV.prototype.handleVerificationError = async function (err, window, skipSuccessMessage) {
			if (err instanceof this.VerificationError && err.error == "FILE_MISSING_AFTER_UPLOAD") {
				this.verified = true;
				let msg = Zotero.getString("sync.storage.error.webdav.fileMissingAfterUpload");
				Zotero.logError(msg);
				if (!skipSuccessMessage) {
					Zotero.Utilities.Internal.errorPrompt(
						Zotero.getString("general.warning"),
						{ message: msg, dialogButtonText: null }
					);
				}
				return false;
			}
			return Base.prototype.handleVerificationError.call(this, err, window, skipSuccessMessage);
		};

		return LibraryWebDAV;
	},
};
