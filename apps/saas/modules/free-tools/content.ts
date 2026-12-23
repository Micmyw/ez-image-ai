import type { ToolId } from "./catalog";

export type GuideShot = {
	file: string;
	width: number;
	height: number;
	alt: string;
	caption: string;
};

type Entry = [heading: string, body: string];
type Row = [string, string, string];

export type GuideSection = {
	id: string;
	link: string;
	heading: string;
	lead: string;
	points: Entry[];
	shot: GuideShot;
	notes: Entry[];
	table?: {
		heading: string;
		columns: Row;
		rows: Row[];
		note: string;
	};
};

type Content = {
	title: string;
	description: string;
	subtitle: string;
	guide: [GuideSection, ...GuideSection[]];
	faq: Entry[];
};

export function screenshotUrl(shot: GuideShot) {
	return `/images/image-tools/guides/${shot.file}.webp`;
}

export const toolContent: Record<ToolId, Content> = {
	compress: {
		title: "Compress Image to 50 KB, 100 KB, 200 KB or a Custom Limit",
		description:
			"Compress or convert JPG, PNG and WebP in your browser. Set a KB limit and maximum width or height, check the exact bytes and save up to 10 images as a ZIP.",
		subtitle:
			"Fit a form’s KB and pixel limits. Keep the original format or switch between JPG, PNG and WebP.",
		guide: [
			{
				id: "target-size",
				link: "Size in KB",
				heading: "How to compress an image to 100 KB",
				lead: "This tool counts 100 KB as 100,000 bytes. For a form that says “under 100 KB”, select 100 KB and check “Strictly under”. The maximum is then 99,999 bytes per image.",
				points: [
					[
						"Choose an original.",
						"Drop in a photo, paste a screenshot or choose “Try this photo” for the 418 KB kingfisher JPG.",
					],
					[
						"Set the limit.",
						"Keep “Same as original” and select Target size. Choose 100 KB or enter your own limit in “Target per image (KB)”. For 1 MB, enter 1000.",
					],
					[
						"Check the result.",
						"Drag the divider across the bird’s eye. Use the 2.5× magnifier to check the feathers along its neck. Read the exact byte count below the preview.",
					],
					[
						"Save the smaller copy.",
						"Select “Download image”. Attach kingfisher-compressed.jpg to the form and keep the original for future edits.",
					],
				],
				shot: {
					file: "compress-100kb-strict",
					width: 1740,
					height: 1223,
					alt: "Compress Image with a 100 KB target and a 99 KB kingfisher JPG in the comparison window.",
					caption:
						"The 418 KB JPG came down to 99 KB. Both sides of the divider show the same 1,440 × 960 image.",
				},
				table: {
					heading: "Image file size at three targets",
					columns: ["Target size", "Enter in KB", "Saved JPG"],
					rows: [
						["50 KB", "50", "49,278 bytes"],
						["100 KB", "100", "99,242 bytes"],
						["200 KB", "200", "196,718 bytes"],
					],
					note: "All three downloads started with the same JPG. Results vary by browser. The middle file came in 758 bytes below 100 KB. If the form allows 200 KB, try that setting for finer detail.",
				},
				notes: [
					[
						"How to fit a photo inside 600 × 600 pixels",
						"Open Resize and enter 600 in both Max width (px) and Max height (px). The 1,440 × 960 kingfisher fits at 600 × 400. A portrait with the same proportions fits at 400 × 600. The editor preserves the aspect ratio and never enlarges smaller images.",
					],
					[
						"When a smaller target is out of reach",
						"If a 50 KB result is still too large, check for a minimum width on the form. “Resize only if needed” lets the editor shrink the image further. Leave it off when the pixel dimensions must stay fixed.",
					],
				],
			},
			{
				id: "image-quality",
				link: "Formats",
				heading: "Which format keeps a transparent background?",
				lead: "Check the edges of the backpack in this example. The checkerboard marks transparent pixels. Converting WebP to JPG fills them with white, which can leave a white box around a product on a dark page.",
				points: [
					[
						"JPG for photographs.",
						"Choose JPG when a form requires JPEG. Start at 80% quality and check faces and lettering. Increase quality if sharp edges look blocky.",
					],
					[
						"PNG for sharp artwork.",
						"Choose PNG for a transparent logo. Lower quality reduces the color palette while retaining transparency. Check fine lettering and gradients at full size.",
					],
					[
						"WebP for smaller web images.",
						"Convert PNG to WebP to try a smaller file with transparent edges. Confirm the destination accepts WebP before sending it.",
					],
				],
				shot: {
					file: "compress-transparent-jpg",
					width: 1560,
					height: 1000,
					alt: "A transparent backpack image in the compressor with a checkerboard on the original side and white behind the JPG result.",
					caption:
						"Changing a transparent WebP to JPG turned the background white. In this example the file also grew from 43 KB to 45 KB.",
				},
				notes: [
					[
						"When the original wins",
						"When the format and dimensions can stay the same, the editor keeps the original if encoding it again would save no space. Look for “Download original”. A format change or a required resize can make the result larger.",
					],
					[
						"Compare two files at the same setting",
						"At 80% quality the kingfisher saved as a 160 KB JPG and a 102 KB WebP at the same dimensions. Both exceeded 100 KB. Choose Target size when a site checks the number of bytes.",
					],
				],
			},
			{
				id: "compress-images",
				link: "Batch",
				heading: "Compress images in a batch and save a ZIP",
				lead: "For a product gallery, give every image the same maximum width and KB limit. Check the busiest scene first. It can take more space than a plain backdrop at the same dimensions.",
				points: [
					[
						"Build the batch.",
						"Select several photos at once or use Add photos to extend the list. A batch can contain up to 10 still images, with a maximum of 25 MB per file and 80 MB in total. Each image must fit within 26 megapixels, with no side longer than 8,192 pixels.",
					],
					[
						"Choose one setting.",
						"Choose 200 KB in Target size. The limit applies to each photo separately. For a gallery with a width limit, open Resize, enter Max width and leave Max height blank.",
					],
					[
						"Review the list.",
						"Select a filename to inspect its preview and dimensions. If one photo needs different settings, remove it and process it separately.",
					],
					[
						"Download the ready images.",
						"Check the number on Download ZIP. The archive includes successful results. You can also save one image from its preview.",
					],
				],
				shot: {
					file: "compress-images-zip-mobile",
					width: 742,
					height: 1915,
					alt: "Mobile batch compression showing three finished JPG files, their individual sizes and the Download ZIP button.",
					caption:
						"On a phone, scroll below the settings to check each file. Here all three photos are ready.",
				},
				table: {
					heading: "Quick settings for a batch",
					columns: ["Preset", "Per image", "Long edge"],
					rows: [
						["Form · JPG", "Under 200 KB", "Original"],
						["Web · WebP", "Under 300 KB", "Up to 1,280 px"],
						["Share · JPG", "Under 1 MB", "Up to 1,920 px"],
					],
					note: "These shortcuts appear after you choose images. Each turns on “Strictly under”. Check the format, dimensions and byte limit before saving.",
				},
				notes: [
					[
						"Check the size of the ZIP",
						"A ZIP adds a little overhead. Check the archive itself against an email attachment limit. Lower the target or send smaller groups if needed. The combined image results can total up to 100 MB.",
					],
					[
						"Keep the best version",
						"Read the smallest number on a receipt or inspect the label on a product. If either looks soft, start again from the original and raise the quality.",
					],
				],
			},
		],
		faq: [
			[
				"How do I keep every image under a file size limit?",
				"Enter the limit in KB and check “Strictly under”. A file exactly at the limit counts as too large. The tool checks the bytes for each image and disables ZIP downloads if any result is too large. Check the flagged photos before saving. The ZIP has its own combined size.",
			],
			[
				"Can I compress an image to exactly 100 KB?",
				"Target size aims for a file at or below the limit. A 99 KB image is a successful result. Extra bytes are never added just to hit a round number.",
			],
			[
				"Can I compress JPG files without losing quality?",
				"Re-encoding a JPG can remove detail. Compare the result at full size. If you need every original pixel unchanged, keep the source file.",
			],
			[
				"Can I make a photo exactly 600 × 600 pixels?",
				"The width and height fields set maximums. To get an exact square, start with a square photo at least 600 pixels across. Crop a rectangular image first. Set both limits to 600 and leave “Resize only if needed” off.",
			],
			[
				"Can I convert JPG to PNG to get a transparent background?",
				"JPG has no transparency to recover. Both PNG and WebP can preserve transparent areas that already exist in the source. JPG turns those areas white.",
			],
			[
				"Does image compression remove photo metadata?",
				"A newly encoded image may lose camera or location data. An unchanged original retains its metadata. Check the saved file separately before sharing it.",
			],
			[
				"Can I compress image files online for free without uploading them?",
				"Yes. Your browser processes the images locally. You can compare and download the results without an account, credits or a watermark.",
			],
		],
	},
	blur: {
		title: "Blur Image Online – Blur Faces and Backgrounds or Hide Text",
		description:
			"Blur faces, soften the background around a subject or hide text with a solid cover. Review marked areas at full size and save a PNG in your browser.",
		subtitle:
			"Tap a face to blur it, keep a subject sharp against a soft background or cover private text before sharing.",
		guide: [
			{
				id: "blur-a-face",
				link: "Faces",
				heading: "How to blur a face in a photo",
				lead: "Select “Blur faces” before opening a group photo. Tap the center of each face you want to hide. The oval stays where you place it, so you can keep nearby faces sharp. For a close-up, drag an ellipse around the face instead.",
				points: [
					[
						"Open the photo.",
						"Use “Choose image”, drag a photo onto the tool or paste an image from your clipboard. To practice first, select “Try this photo”. The example opens with one face blurred. Undo that edit to start with the original.",
					],
					[
						"Outline the face.",
						"With Blur and Ellipse selected, tap a face. Use Tap size to fit the oval around the forehead, cheeks and chin. It changes the last oval you tapped and sets the size for the next tap. You can also drag from corner to corner to draw a custom oval.",
					],
					[
						"Adjust the strength.",
						"Move Strength until the eyes, mouth and nose look soft enough. In Blur Image, the slider changes your last selection if it uses the current effect. Adjust it before drawing again. If the ellipse misses part of the face, undo it and draw a larger one.",
					],
					[
						"Compare and save.",
						"Select “Review PNG” and step through each marked area at full size. If a face is still recognizable, choose “Cover this area” to apply a solid patch. Look for any missed faces before you download the PNG.",
					],
				],
				shot: {
					file: "blur-face-ellipse",
					width: 1740,
					height: 1260,
					alt: "Blur Image editor with an ellipse softening the face in a street portrait at 65% strength.",
					caption:
						"The ellipse softens the face at 65% strength. The scarf and the street outside the oval keep their original detail.",
				},
				table: {
					heading: "Which selection fits the image?",
					columns: ["Shape", "Use it for", "What to include"],
					rows: [
						["Ellipse", "A face or round badge", "Chin and hairline"],
						["Rectangle", "Text, plates or a screen", "First and last characters"],
						["Brush", "A reflection or uneven outline", "Gaps between strokes"],
					],
					note: "Edit areas applies the effect inside each mark. Blur background keeps one selected region in focus and softens the area around it.",
				},
				notes: [
					[
						"How to blur faces in a group",
						"In a class photo, work across the back row first. Tap each face, then adjust Tap size for anyone farther away. Check for people standing between rows. Use a small Brush along overlapping edges.",
					],
					[
						"When a face blur is not enough",
						"A name tag, school logo or reflection can still identify someone. Use Cover over the whole detail and inspect the result at full size.",
					],
				],
			},
			{
				id: "blur-text",
				link: "Text",
				heading: "How to blur text in a screenshot",
				lead: "A support ticket may show a useful error next to a private email address. Blur or pixelation can leave letters recognizable. Use Cover to hide the address while leaving the error readable.",
				points: [
					[
						"Choose a rectangle.",
						"Choose “Hide text” before pasting the screenshot. If it is already open, choose Edit areas, Cover and Rectangle.",
					],
					[
						"Include the whole line.",
						"Drag past the last character and below the bottom of the text. In a list, use a separate rectangle for each private field. This keeps useful information such as dates, totals and column titles readable.",
					],
					[
						"Check repeated text.",
						"Check the tab, search field, sidebar and notifications. A name hidden in a message can still appear in the title. Cover each copy that should stay private.",
					],
					[
						"Review the saved view.",
						"Open Review PNG and use Next area to inspect each mark. Choose Cover this area for one readable word. If letters extend past its edges, go back to editing and draw a larger rectangle.",
					],
				],
				shot: {
					file: "blur-text-rectangle",
					width: 1560,
					height: 812,
					alt: "A screenshot of three filenames in Blur Image with a solid rectangle covering only the middle filename.",
					caption:
						"Here Cover hides the middle filename. The two other names, the file sizes and the check marks remain visible.",
				},
				notes: [
					[
						"Cover several names in one step",
						"With at least two areas marked, choose Review PNG and then Cover all areas. This turns the marked shapes and brush strokes into solid covers. It leaves background blur and whole-image effects alone. One Undo restores the previous effects.",
					],
					[
						"Review the exported screenshot",
						"Download PNG keeps the original pixel dimensions. Open the file and zoom in around each block. The dot on an “i” or the tail of a “g” can peek out. Check the filename for personal information too.",
					],
				],
			},
			{
				id: "pixelate-image",
				link: "Background",
				heading: "How to blur a background and keep a face sharp",
				lead: "Keep the face in focus and soften the busy street in one tap. The oval fades gradually at the edges. For a sharp border around a product or a screen, use a rectangle.",
				points: [
					[
						"Place the focus area.",
						"Choose “Soften background” before opening a photo. Tap the subject to keep an oval sharp. Adjust Focus size to include the hair and scarf, then set Strength for the street behind them.",
					],
					[
						"Draw a custom shape.",
						"Drag an Ellipse around a portrait or a Rectangle around a product. A new focus area replaces the previous one. Choose Undo to bring it back.",
					],
					[
						"Follow an uneven outline.",
						"For loose hair or two people standing apart, undo the focus area and choose Edit areas, Blur and Brush. Paint the background in short strokes. Use a small brush near the shoulders.",
					],
					[
						"Check the edges.",
						"Look for a ring of sharp street detail around the subject. Tighten the oval or use the brush to soften the gap.",
					],
				],
				shot: {
					file: "blur-background-focus",
					width: 537,
					height: 1370,
					alt: "Mobile editor with Blur background and Ellipse selected. The face stays in focus and the street is blurred.",
					caption:
						"The clear oval covers the face and part of the scarf. Focus size is 56% and the background strength is 65%.",
				},
				notes: [
					[
						"How to pixelate an image on a phone",
						"To hide a face with blocks, choose Edit areas, Pixelate and Ellipse. Drag around the face. Raise Strength for larger blocks.",
					],
					[
						"Make a background for a slide",
						"Choose Edit areas, Blur and “Apply to whole image”. Adjust Strength until the busy edges soften. Check your smallest text against the saved PNG in the slide.",
					],
				],
			},
		],
		faq: [
			[
				"Can I blur an image online for free?",
				"Yes. Blur Image runs in your browser. You can edit and save a PNG without uploading your photo, signing in or spending credits.",
			],
			[
				"Can I blur faces automatically?",
				"You choose each face by hand. Select “Blur faces” and tap each one. Check the full photo for reflections and people in the background before sharing.",
			],
			[
				"Does background blur automatically trace the subject?",
				"No. You choose the outline by hand. Blur background protects one ellipse or rectangle. Use the Brush in Edit areas to work around a more complex shape.",
			],
			[
				"How do I blur text in a photo with the keyboard?",
				"Select an effect and shape, then focus the image. Move with the arrow keys. Press Enter to start and finish a selection. Shift makes larger steps. Escape cancels.",
			],
			[
				"Which files can I use?",
				"Choose one still JPG, PNG or WebP up to 25 MB and 16 megapixels, with no side longer than 8,192 pixels.",
			],
			[
				"Can I remove blur from a saved image?",
				"You can undo edits while the photo is open. The exported PNG has no editable layers. Keep the original if you might need a different result.",
			],
		],
	},
	heic: {
		title: "HEIC to JPG Converter – Also Save as PNG or WebP",
		description:
			"Convert HEIC or HEIF to JPG, PNG or WebP in your browser. Rotate iPhone photos, set pixel and KB limits, then download one file or a ZIP of up to 10 images.",
		subtitle:
			"Turn iPhone photos into JPGs for forms and email, or choose PNG or WebP. Rotate individual photos before saving.",
		guide: [
			{
				id: "convert-heic",
				link: "One photo",
				heading: "How to convert HEIC to JPG online",
				lead: "If a form rejects your iPhone photo, start with the HEIC or HEIF original. JPG is the default output. Changing the filename alone leaves the photo data in its original format.",
				points: [
					[
						"Select the original.",
						"Choose a local HEIC or HEIF file, drop it here or select “Try this photo” to open the railway example. Your photos stay in the browser.",
					],
					[
						"Check the orientation.",
						"If the horizon is sideways, use Rotate left or Rotate right to turn this photo 90 degrees.",
					],
					[
						"Choose a quality setting.",
						"Try Detail at 90% and inspect the railings at 2.5×. If the form specifies a file size, switch to Target size and enter the limit in KB.",
					],
					[
						"Save the JPG file.",
						"Choose Download JPG. Open the .jpg copy and check the orientation before attaching it to the form.",
					],
				],
				shot: {
					file: "heic-convert-jpg",
					width: 1740,
					height: 1184,
					alt: "HEIC to JPG converter preview of the railway photo at 90% quality with original and output sizes.",
					caption:
						"The railway HEIC file is 134 KB. At 90% quality the JPG is 202 KB and keeps the original 960 × 540 pixels.",
				},
				table: {
					heading: "Which format should I choose?",
					columns: ["Save as", "Best fit", "Watch for"],
					rows: [
						["JPG", "Forms and email", "Fine detail at low quality"],
						["PNG", "Artwork or text", "Larger photo files"],
						["WebP", "Web pages", "Site support"],
					],
					note: "Use Output format to change the whole batch. For two formats, save one set, switch formats and save again.",
				},
				notes: [
					[
						"Why is the JPG larger than the HEIC?",
						"HEIC can store a detailed photo in fewer bytes than a high-quality JPG. If you need a smaller attachment, choose Target size and enter the limit from your form.",
					],
				],
			},
			{
				id: "heic-to-png",
				link: "PNG",
				heading: "How to convert HEIC to PNG or WebP",
				lead: "Use the same photo for two jobs. Save a full-color PNG to mark up in an editor, then make a lighter WebP for a web page. You can switch formats without opening the file again.",
				points: [
					[
						"Choose PNG.",
						"Select PNG in Output format. Choose Quality and leave it at 100% to keep the decoded colors. A KB limit can reduce the number of colors.",
					],
					[
						"Fit the layout.",
						"For a 640 px column, open Resize and enter 640 in Max width (px). Leave Max height (px) blank. The 960 × 540 railway photo fits at 640 × 360.",
					],
					[
						"Download the PNG.",
						"Use Reset size first if you need the original dimensions. Save this copy before changing the format.",
					],
					[
						"Make a WebP copy.",
						"Choose WebP and keep the same limits. Compare the file size and inspect the railings on the bridge. Download WebP when the detail looks right.",
					],
				],
				shot: {
					file: "heic-convert-png",
					width: 1740,
					height: 1380,
					alt: "HEIC to PNG editor with a 640 pixel width limit and the resulting 640 by 360 railway photograph.",
					caption:
						"Setting only the width keeps the original proportions. The train and lighthouse both stay in the frame.",
				},
				notes: [
					[
						"HEIC to PNG for repeated edits",
						"PNG avoids another round of JPEG compression. It cannot restore detail already lost in the original.",
					],
					[
						"HEIC to WebP for a website",
						"The Web preset targets less than 300 KB with a 1,280 px maximum edge. For an existing 640 px layout, switch only Output format to keep your width limit.",
					],
				],
			},
			{
				id: "batch-conversion",
				link: "Batch",
				heading: "Batch convert HEIC photos on Windows or Mac",
				lead: "A camera folder can contain both HEIC and JPG files. Sort by file type in File Explorer or Finder, then select only the HEIC and HEIF originals. In this batch, the existing JPG is the one file that failed.",
				points: [
					[
						"Test one photo.",
						"Save a sample in the format you need. Open it in the app or form that rejected the original.",
					],
					[
						"Add the remaining photos.",
						"Choose Add photos for a batch of up to 10. Allow up to 25 MB per input and 80 MB combined. Each original must fit within 26 megapixels and 8,192 pixels per side.",
					],
					[
						"Review individual results.",
						"Select a filename to rotate just that photo. The batch shares one output format, pixel limits and quality or KB target. Each picture keeps its own rotation.",
					],
					[
						"Download the ZIP.",
						"Check the count on Download ZIP. The archive contains the successful conversions. Duplicate names get a number so both copies survive. The combined image results can total up to 100 MB.",
					],
				],
				shot: {
					file: "heic-to-jpg-batch",
					width: 1560,
					height: 1046,
					alt: "HEIC to JPG batch with two converted HEIC photos and a JPG input marked Failed. Download ZIP shows two results.",
					caption:
						"Two of the three files converted. The third was already a JPG. The ZIP contains railway.jpg and railway (2).jpg.",
				},
				notes: [
					[
						"What if one HEIC file fails?",
						"Open the failed row and check the file type. If the original is in cloud storage, download the full file and try it on its own. Some HEIF encodings need a different decoder.",
					],
					[
						"Fit landscape and portrait photos in the same space",
						"Open Resize and set both pixel limits to 640. The 960 × 540 railway image fits at 640 × 360. Turn it a quarter turn and it fits at 360 × 640. The converter keeps the aspect ratio without cropping or enlarging smaller photos.",
					],
				],
			},
			{
				id: "jpg-quality",
				link: "iPhone",
				heading: "How to convert HEIC to JPG on iPhone",
				lead: "Pick the original from Photos or Files. If your iPhone supplies a JPG automatically, check that copy first. It may already meet the site’s requirements.",
				points: [
					[
						"Find the saved copy.",
						"Tap Download JPG. Check the browser’s download list or the Downloads folder in Files if the copy is missing from Photos.",
					],
					[
						"Fit a file size limit.",
						"For “under 150 KB”, select Target size, enter 150 and check “Strictly under”. The maximum is 149,999 bytes per photo. For a 1 MB limit, enter 1000.",
					],
					[
						"Check fine detail.",
						"Inspect faces and lettering. If the result looks soft, try a larger KB target if the form permits it.",
					],
					[
						"Keep the HEIC original.",
						"Each download is a still image. Keep the original for Live Photo motion, portrait depth or the original color information.",
					],
				],
				shot: {
					file: "heic-to-jpg-quality-mobile",
					width: 742,
					height: 1272,
					alt: "Phone view of the JPG quality slider at 70%, showing a 117 KB result from a 134 KB HEIC photo.",
					caption:
						"At 70%, the converted photo is 12% smaller than the original HEIC. Other pictures can give very different results.",
				},
				table: {
					heading: "JPG quality and file size",
					columns: ["Quality", "Saved JPG", "Under 150 KB?"],
					rows: [
						["90%", "202,059 bytes", "No"],
						["80%", "145,359 bytes", "Yes"],
						["70%", "116,948 bytes", "Yes"],
					],
					note: "We opened the same railway photo for each comparison. For a 150 KB limit, 80% was the highest of these three settings that fit. A different photo may need a different setting.",
				},
				notes: [
					[
						"Why a JPG can take more space",
						"HEIC often stores a scene more efficiently than JPEG. The railway JPG at 90% takes more space than its HEIC source. At 80%, it fits a 150 KB form while keeping all 960 × 540 pixels.",
					],
					[
						"How to save future iPhone photos as JPEG",
						"On a supported iPhone, open Settings, tap Camera, then Formats and choose Most Compatible. This changes how the camera saves new pictures. Existing HEIC files still need conversion.",
					],
				],
			},
		],
		faq: [
			[
				"Can I convert HEIF to PNG or WebP?",
				"Yes, if your browser or the local decoder can read the image inside the HEIF file. Choose PNG or WebP in Output format. JPG is selected by default and uses the same format as JPEG.",
			],
			[
				"Why is Download ZIP disabled after I set a KB limit?",
				"With “Strictly under” selected, one result at or above the limit blocks the ZIP. Check the flagged photo. Allow “Resize only if needed” if smaller dimensions are acceptable, or remove that photo and save it separately.",
			],
			[
				"How do I fix a sideways JPG after converting a HEIC?",
				"Select the photo and choose Rotate left or Rotate right below the preview. Two quarter turns correct an upside-down photo. Download the JPG again. The saved pixels include the rotation, so the receiving app does not need an orientation tag.",
			],
			[
				"Is the HEIC to JPG converter free?",
				"Yes. The converter runs in your browser without an account, upload, watermark or credit charge. You can process another batch after saving the current one.",
			],
			[
				"Can I convert HEIC to JPG without losing quality?",
				"JPEG is a lossy format. A higher quality setting can preserve more visible detail, but the new file cannot replace the original for every editing task.",
			],
			[
				"Will the JPG file keep my date and location?",
				"Do not rely on the JPG to preserve camera metadata, location or capture time. Keep the HEIC file if those details matter.",
			],
			[
				"Can I convert a Live Photo to JPG?",
				"You can convert the still HEIC image. The downloaded JPG will not include motion, audio or any additional frames.",
			],
		],
	},
};
