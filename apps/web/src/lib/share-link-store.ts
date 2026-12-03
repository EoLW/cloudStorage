const KEY = "cloudstorage:share-links:v1";

type LinkMap = Record<string, string>;

function read(): LinkMap {
	try {
		const raw = window.localStorage.getItem(KEY);
		if (!raw) {
			return {};
		}
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as LinkMap) : {};
	} catch {
		return {};
	}
}

export function rememberShareLink(shareId: string, url: string) {
	try {
		const map = read();
		map[shareId] = url;
		window.localStorage.setItem(KEY, JSON.stringify(map));
	} catch {
		// 仅影响分享管理页的复制链接。
	}
}

export function recallShareLink(shareId: string): string | null {
	try {
		return read()[shareId] ?? null;
	} catch {
		return null;
	}
}
