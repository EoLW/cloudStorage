type Rpc = <T>(path: string, input: unknown) => Promise<T>;

export function smokeCleanup(rpc: Rpc) {
	const actions = new Map<string, () => Promise<unknown>>();
	const defer = (key: string, action: () => Promise<unknown>) => {
		actions.set(key, action);
		return () => actions.delete(key);
	};
	return {
		defer,
		node(id: string) {
			defer(id, async () => {
				const ids = [id];
				await rpc("files/delete", { ids });
				const result = await rpc<{ deleted: number }>("trash/deleteForever", {
					ids,
				});
				if (result.deleted !== 1) throw new Error("目录未清理");
			});
		},
		share(id: string) {
			defer(id, async () => {
				await rpc("shares/revoke", { id });
				await rpc("shares/purge", { id });
			});
		},
		credential(id: string) {
			defer(id, () => rpc("webdav/revokeCredential", { id }));
		},
		async finish() {
			let failed = false;
			for (const [key, action] of [...actions].reverse()) {
				try {
					await action();
				} catch {
					failed = true;
					console.warn(`清理失败，请核查本次资源 ${key}`);
				}
			}
			if (failed) process.exitCode = 1;
		},
	};
}
