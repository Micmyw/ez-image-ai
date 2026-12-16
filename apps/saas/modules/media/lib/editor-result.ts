export async function requestPrivateDownload(
	assetId: string,
	dependencies: {
		getAccessUrl(assetId: string): Promise<{ url: string }>;
		navigate(url: string): void;
	},
): Promise<boolean> {
	try {
		const result = await dependencies.getAccessUrl(assetId);
		dependencies.navigate(result.url);
		return true;
	} catch {
		return false;
	}
}
