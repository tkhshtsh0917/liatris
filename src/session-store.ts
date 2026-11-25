/** Persisted state for a single origin and application scope. */
export type SessionState = {
	id: string;
	number: number;
	startedAtMs: number;
	lastActivityMs: number;
};

type Update = (previous: unknown) => SessionState | null;

/** Updates session state atomically and resolves after committing it. */
export interface SessionStore {
	update(key: string, next: Update): Promise<SessionState | null>;
}

/** Explicit nonpersistent mode, for one tab or unit tests. */
export function memorySessionStore(): SessionStore {
	const states = new Map<string, SessionState>();
	return {
		async update(key, next) {
			const state = next(states.get(key));
			if (state === null) states.delete(key);
			else states.set(key, state);
			return state;
		},
	};
}

function connectSessionDatabase(factory: IDBFactory): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const open = factory.open("liatris", 1);
		let blocked = false;

		open.onupgradeneeded = () => open.result.createObjectStore("sessions");
		open.onblocked = () => {
			blocked = true;
			reject(new Error("session database upgrade blocked"));
		};
		open.onerror = () => reject(open.error);
		open.onsuccess = () => {
			const db = open.result;
			if (blocked) db.close();
			else resolve(db);
		};
	});
}

function updateSession(tx: IDBTransaction, key: string, next: Update) {
	return new Promise<SessionState | null>((commit, fail) => {
		const store = tx.objectStore("sessions");
		const read = store.get(key);
		let state: SessionState | null = null;
		let updateError: unknown;

		tx.oncomplete = () => commit(state);
		tx.onabort = () =>
			fail(updateError ?? tx.error ?? new Error("session transaction aborted"));
		read.onsuccess = () => {
			try {
				state = next(read.result);
				if (state === null) store.delete(key);
				else store.put(state, key);
			} catch (error) {
				updateError = error;
				tx.abort();
			}
		};
	});
}

/** Shares session updates across tabs and reconnects when a database is closed. */
export async function openSessionStore(
	factory: IDBFactory = globalThis.indexedDB,
): Promise<SessionStore> {
	let connection: Promise<IDBDatabase> | undefined;

	function connect() {
		if (connection) return connection;

		const attempt = connectSessionDatabase(factory).then(
			(db) => {
				const invalidate = () => {
					if (connection === attempt) connection = undefined;
					db.close();
				};
				db.addEventListener("versionchange", invalidate, { once: true });
				db.addEventListener("close", invalidate, { once: true });
				return db;
			},
			(error: unknown) => {
				if (connection === attempt) connection = undefined;
				throw error;
			},
		);
		connection = attempt;
		return attempt;
	}

	async function beginUpdate() {
		const attempt = connect();
		const db = await attempt;
		try {
			return db.transaction("sessions", "readwrite");
		} catch (error) {
			// The browser may close the connection before dispatching its close event.
			if (
				!(error instanceof DOMException) ||
				error.name !== "InvalidStateError"
			)
				throw error;
			if (connection === attempt) connection = undefined;

			return (await connect()).transaction("sessions", "readwrite");
		}
	}

	await connect();
	return {
		async update(key, next) {
			return updateSession(await beginUpdate(), key, next);
		},
	};
}
