// Paths with complete, immutable Next route responses in the same build.
export const prerenderedMetadata = {
	"/sitemap.xml": "application/xml",
	"/sitemap-images.xml": "application/xml; charset=utf-8",
	"/robots.txt": "text/plain",
	"/icon.png": "image/png",
	"/opengraph-image": "image/png",
};

// Keep the bytes at namespaced URLs so OpenNext can still route an authenticated
// navigation to an organization whose historical slug matches a browser filename.
export const publicIcons = {
	"/favicon.ico": "/images/branding/favicon.ico",
	"/apple-touch-icon.png": "/images/branding/apple-touch-icon.png",
	"/apple-touch-icon-precomposed.png": "/images/branding/apple-touch-icon.png",
};

// EzPic does not currently advertise an installable app.
export const webManifestPaths = ["/manifest.json", "/manifest.webmanifest", "/site.webmanifest"];

// These are deployment-local byte streams, never a second public document URL.
export const editorDocumentPrefix = "/_editor-documents/";
export const documentHeaders = [
	"content-security-policy",
	"x-content-type-options",
	"x-frame-options",
	"referrer-policy",
	"permissions-policy",
	"strict-transport-security",
	"link",
	"vary",
];

export function editorDocumentGroup(path) {
	return `${editorDocumentPrefix}${path === "/" ? "home" : "create"}-`;
}
export function editorDocumentPath({ path, lang, consent, bot, example = "" }) {
	return `${editorDocumentGroup(path)}${lang}-${consent}-${bot}${example ? "-" + example : ""}.bin`;
}

export const workerFirstMetadataPaths = [
	...Object.keys(prerenderedMetadata),
	...Object.keys(publicIcons),
	...webManifestPaths,
	`${editorDocumentPrefix}*`,
];
