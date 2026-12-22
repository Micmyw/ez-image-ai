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
		title: "Compress Image to 100 KB, 200 KB or a Custom Size",
		description:
			"Compress JPG, PNG or WebP files to a target in KB. Check each result against your limit, allow resizing only when needed and download a photo or ZIP. No uploads.",
		subtitle:
			"Fit a JPG, PNG or WebP to a form’s file limit. Keep the original dimensions unless you allow resizing.",
		guide: [
			{
				id: "target-size",
				link: "Size in KB",
				heading: "How to compress an image to 100 KB",
				lead: "A photo can be the right width and height and still be too large for a form. If the limit says 100 KB, start with Target size. Compress Image will look for a smaller file at the same pixel dimensions. You can try the entire process with the kingfisher photo above.",
				points: [
					[
						"Choose an original.",
						"Click “Choose images”, drop a photo onto the tool or paste a screenshot. To follow this example, select “Try this photo”. The original JPG is 418 KB and measures 1,440 × 960 pixels.",
					],
					[
						"Set the limit.",
						"Leave Output format set to “Same as original”. Select “Target size” and choose the 100 KB preset. For a different limit, enter the number alone in the “Target per image (KB)” box.",
					],
					[
						"Check the result.",
						"Read the new file size under the preview. Drag the divider across the bird’s eye and the fine feathers along its neck. Use the 2.5× magnifier to inspect those edges. Changes are easier to spot there than in the distant trees.",
					],
					[
						"Save the smaller copy.",
						"Select “Download image”. Look for kingfisher-compressed.jpg in Downloads. When you attach a photo to the form, check the filename and size once more. Your original stays in its folder.",
					],
				],
				shot: {
					file: "compress-image-to-100kb",
					width: 1560,
					height: 1045,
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
					note: "All three downloads started with the same JPG. Results vary by browser. The 100 KB setting left 758 bytes to spare. The larger 200 KB allowance can help retain detail if the form permits it.",
				},
				notes: [
					[
						"How do I set a limit in megabytes?",
						"To compress image files to 1 MB, enter 1000. For 2 MB, enter 2000. The tool counts 1,000 bytes per kilobyte. If a website says “under 1 MB” and rejects a borderline file, try 950 KB to leave room. A separate width or height requirement needs a resize.",
					],
					[
						"When a smaller target is out of reach",
						"To compress an image to 50 KB, enter 50. If the warning shows extra bytes, check whether the form also sets a minimum width. If smaller dimensions are allowed, turn on “Resize only if needed”. Compare the new width and height with the form’s requirements before saving. Otherwise try WebP if the form accepts it.",
					],
				],
			},
			{
				id: "image-quality",
				link: "Formats",
				heading: "How to compress an image and keep small text clear",
				lead: "A tight file size limit can make small text hard to read. If you have room to choose, try the Quality slider in Compress Image. Start at 80% and compare the original with the result. The percentage controls how much detail the encoder keeps. It does not mean the file will be 80% smaller. Open both files at the same zoom. A small preview can hide blocky edges that become obvious when you enlarge an image to read a label.",
				points: [
					[
						"JPG for photographs.",
						"Look at skin, hair and smooth skies. Increase Quality if blocks form around edges or the sky breaks into stripes. Save each attempt from the original photo to avoid adding another round of JPEG compression.",
					],
					[
						"PNG for sharp artwork.",
						"When you compress PNG images, a lower quality setting reduces the number of colors while keeping transparency. Check thin lettering, brand colors and gradients. A flat logo can look unchanged even when a shaded illustration starts showing bands.",
					],
					[
						"WebP for smaller web images.",
						"WebP can keep transparent edges and often reduces image file size. Confirm that the destination accepts WebP before changing formats, especially for applications that list only JPG and PNG.",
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
						"A file that has already been optimized can grow when encoded again. When the file format stays the same, Compress Image keeps whichever version is smaller. If both sizes match, it keeps the original. “Download original” gives you that unchanged file. A requested format change still produces the chosen format.",
					],
					[
						"Compare two files at the same setting",
						"To compare formats, compress an image from its original file each time. At 80% quality, the kingfisher photo saved as a 160 KB JPG and a 102 KB WebP. Both retained the same dimensions. Check the feather detail in each before deciding. Here, WebP cut the image file size further, but even that version was just over a 100 KB limit.",
					],
				],
			},
			{
				id: "compress-images",
				link: "Batch",
				heading: "Compress images in a batch and save a ZIP",
				lead: "Suppose you need three product photos under 200 KB each. You can compress image files together and inspect the one with the most detail first. A busy background can take more space than a plain backdrop even when two images have identical dimensions.",
				points: [
					[
						"Build the batch.",
						"Select several photos at once or use Add photos to extend the list. A batch can contain up to 10 still images, with a maximum of 25 MB per file and 80 MB in total. Each image must fit within 26 megapixels, with no side longer than 8,192 pixels.",
					],
					[
						"Choose one setting.",
						"Select Target size and choose the 200 KB preset for this example. That allowance applies to each image separately. If you need the entire set under 200 KB, set a smaller target per image and check the total above the file list.",
					],
					[
						"Review the list.",
						"Select a filename in Compress Image to see its preview. Look for an original kept unchanged or a result above target. Use the remove button beside a photo if it needs different settings, then compress that image on its own.",
					],
					[
						"Download the ready images.",
						"When processing ends, compare the number on Download ZIP with the number you selected. The archive includes successful results. You can also download a single image from the preview without saving the full set.",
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
				notes: [
					[
						"Check the size of the ZIP",
						"A ZIP keeps images together for one download. Most of the space savings come from reducing image file size before packing. If the email attachment is still too large, lower the target or send smaller groups. The combined results can total up to 100 MB.",
					],
					[
						"Keep the best version",
						"Open a saved image at its intended size and check the details a viewer needs. If you compress an image of a receipt, read the smallest number. For a product photo, inspect the edges. If either looks soft, return to Compress Image with the original and raise the quality before trying again.",
					],
				],
			},
		],
		faq: [
			[
				"Can I compress an image to exactly 100 KB?",
				"Target size aims for a file at or below the limit. A 99 KB image is a successful result. Extra bytes are never added just to hit a round number.",
			],
			[
				"Can I compress JPG files without losing quality?",
				"Re-encoding a JPG can remove detail. Compare the result at full size. If you need every original pixel unchanged, keep the source file.",
			],
			[
				"Why is my image still too wide after compression?",
				"The KB target controls file size. By default Compress Image keeps the original dimensions. “Resize only if needed” scales both sides proportionally when compression alone misses the limit. If a form requires exactly 600 × 600 pixels, crop and resize to that square first.",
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
		title: "Blur Image Online – Blur Faces or Cover Text in a Screenshot",
		description:
			"Blur faces, pixelate a selection or hide private text with a solid cover. Review each marked area at full size before downloading a PNG. No upload or sign-in.",
		subtitle:
			"Mark faces, text or part of a photo by hand. Review each area at full size before saving your PNG.",
		guide: [
			{
				id: "blur-a-face",
				link: "Faces",
				heading: "How to blur a face in a photo",
				lead: "You can blur faces at the edge of a group photo while keeping everyone in the center sharp. Start with an ellipse around the first person you want to hide. Blur Image lets you choose each area by hand, so you can leave a nearby face, sign or costume untouched.",
				points: [
					[
						"Open the photo.",
						"Use “Choose image”, drag a photo onto the tool or paste an image from your clipboard. To practice first, select “Try this photo”. The example opens with one face blurred. Undo that edit to start with the original.",
					],
					[
						"Outline the face.",
						"Select Blur and Ellipse. Imagine a box around the face. Drag from just above the top left corner of that box to just below the opposite corner. The ellipse should include the forehead, cheeks and chin.",
					],
					[
						"Adjust the strength.",
						"Move Strength until the eyes, mouth and nose look soft enough. In Blur Image, the slider changes your last selection if it uses the current effect. Adjust it before drawing again. If the ellipse misses part of the face, undo it and draw a larger one.",
					],
					[
						"Compare and save.",
						"Select “Original” to check the unedited photo, then “Show edits” to return. Choose “Download PNG”. Open the saved image at full size to check the edges of each selection before sharing.",
					],
				],
				shot: {
					file: "blur-a-face",
					width: 1560,
					height: 1011,
					alt: "Blur Image editor with an ellipse softening the face in a street portrait at 65% strength.",
					caption:
						"The example uses Ellipse at 65%. The scarf and the buildings remain sharp outside the face blur.",
				},
				table: {
					heading: "Which selection fits the image?",
					columns: ["Shape", "Use it for", "What to include"],
					rows: [
						["Ellipse", "A face or round badge", "Chin and hairline"],
						["Rectangle", "Text, plates or a screen", "First and last characters"],
						["Brush", "A reflection or uneven outline", "Gaps between strokes"],
					],
					note: "A shape controls where the edit lands. Blur, Pixelate and Cover control what happens inside it.",
				},
				notes: [
					[
						"How to blur faces in a group",
						"Draw a separate ellipse for each person. Use smaller selections for people farther from the camera. When two people overlap, use a small Brush along the shared edge. Undo removes the last selection. In the editor, Ctrl+Z or Command+Z does the same. In a class photo, start at the left of the back row and work across. Repeat for each row. This makes it easier to spot someone standing between two taller people.",
					],
					[
						"When a face blur is not enough",
						"A name tag, school logo or reflection can identify someone even after you blur a face. Scan the background too. If you blur text in the background or on a badge, look at it again at full size. For a stronger visual block, choose Cover and draw over the entire identifying area.",
					],
				],
			},
			{
				id: "blur-text",
				link: "Text",
				heading: "How to blur text in a screenshot",
				lead: "Suppose you’re sharing a support ticket with a colleague. You need the error message to stay readable and the customer’s details to disappear. A soft blur can draw attention away from a label, but a reader may still recognize letters. In Blur Image, use Cover for an address, account number or private message.",
				points: [
					[
						"Choose a rectangle.",
						"Choose “Hide text” before pasting a screenshot to start with Rectangle and Cover. If the image is already open, choose those two controls in the editor. Start a little above and to the left of the first character.",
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
						"Open Review PNG. Use Next area to inspect each selection. If a blurred word is still readable, choose Cover this area to replace that effect with a solid block. Check the corners and edges. If any letters extend beyond the block, go back to editing and draw a larger rectangle.",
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
						"Can I blur text and cover a name in the same image?",
						"Yes. Draw a solid block over the name first. You can then soften the area around that block or pixelate a second area. Solid covers stay on top of later effects. To remove one, use Undo until you reach that edit. Redo restores a step if you went back too far.",
					],
					[
						"Review the exported screenshot",
						"When you blur an image, Download PNG saves a copy at the original pixel dimensions. Open the file outside the editor and zoom in. Look for fragments of letters just above and below each block. The dot on an “i” or the tail of a “g” can fall outside a selection that looked fine at phone size. Check the filename too. A name in the filename is visible to the recipient even when the picture looks clean.",
					],
				],
			},
			{
				id: "pixelate-image",
				link: "Pixelate",
				heading: "Pixelate an image or blur the background by hand",
				lead: "A blur blends nearby colors. Pixelate breaks the selected area into visible blocks. Compare both on the same portrait to see how the effect changes the mood. For a soft background behind a title, you can also blur an image from edge to edge.",
				points: [
					[
						"Pixelate a face.",
						"Open the portrait example and undo the first edit. Select Pixelate and Ellipse, then drag around the face. Move Strength to change the block size. Large blocks hide more detail, but the colors and outline may still be recognizable.",
					],
					[
						"Blur part of an image.",
						"Choose Brush and set a size that fits the area. The circle under your pointer shows the brush width. Use short strokes near the edge so Undo removes only a small part of your work. A larger brush helps fill open areas such as sky or pavement.",
					],
					[
						"Blur image backgrounds.",
						"Work around the person or object you want to keep sharp. Start with a narrow brush near hair and shoulders, then increase Brush size as you move away. If you want to blur faces in the background too, switch to Ellipse for those small areas. You draw the boundary yourself.",
					],
					[
						"Soften the entire photo.",
						"Choose Blur and click “Apply to whole image”. Adjust Strength until text stands out against the background. If you want the foreground sharp again, undo the whole image effect and brush over just the background.",
					],
				],
				shot: {
					file: "pixelate-image-mobile",
					width: 742,
					height: 1568,
					alt: "Mobile Blur Image controls with Pixelate and Ellipse selected over a face in the portrait.",
					caption:
						"On a phone, Pixelate replaces the smooth face blur with blocks. The selection stays local to the face.",
				},
				notes: [
					[
						"How to blur faces on a phone",
						"Open Blur Image in your browser and select a JPG, PNG or WebP photo. Scroll beside the picture to reach the controls. Dragging on the image makes a mark. To blur a face in a small photo, draw slightly beyond the outline. Tap Undo to correct a misplaced mark.",
					],
					[
						"Choose the right version to share",
						"When you blur an image for a slide, check that the smallest text stays legible against the softened background. A pixelated image can make an edit obvious to the viewer. For information that must stay unreadable, use Cover. Save the edited copy. When you share the photo, check the attachment preview and make sure you selected the edited PNG.",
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
				"You select each face manually. To blur a face without touching someone right beside it, start with an ellipse and use a small brush along the edge.",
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
		title: "HEIC to JPG Converter – Set a Size Limit for iPhone Photos",
		description:
			"Convert HEIC or HEIF to JPG in your browser. Set a target file size for each iPhone photo or adjust quality, then download a single JPG or a ZIP for free.",
		subtitle:
			"Turn iPhone photos into JPGs for forms or email. Set a limit per photo or choose the quality for a whole batch.",
		guide: [
			{
				id: "convert-heic",
				link: "One photo",
				heading: "How to convert HEIC to JPG online",
				lead: "A photo opens on your iPhone, but the application form asks for a JPG. Use the converter above to make a compatible copy. Start with the original HEIC file and keep it for later edits. The new JPG is the copy you’ll attach to the form.",
				points: [
					[
						"Select the original.",
						"Click “Choose HEIC photos” or drop your HEIC or HEIF file onto the converter. To see the steps before choosing a personal photo, select “Try this photo”. It opens the railway example in the HEIC to JPG converter.",
					],
					[
						"Wait for the preview.",
						"Your browser may need to load a decoder the first time it opens your HEIC file. Your iPhone photos stay on your device. Once the preview appears, check that the picture is upright and the whole frame is visible.",
					],
					[
						"Choose a quality setting.",
						"Start with Detail at 90% for a photo with fine lines. The bars under the preview compare the original file size with the new JPG size. A larger result can still be a successful conversion.",
					],
					[
						"Save the JPG file.",
						"Select Download JPG, then open the saved copy before attaching it. If both files have the same base name, look for the .jpg extension in the download folder.",
					],
				],
				shot: {
					file: "heic-to-jpg-converter",
					width: 1560,
					height: 935,
					alt: "HEIC to JPG converter preview of the railway photo at 90% quality with original and output sizes.",
					caption:
						"The railway HEIC file is 134 KB. At 90% quality the JPG is 202 KB and keeps the original 960 × 540 pixels.",
				},
				notes: [
					[
						"HEIC, HEIF and JPG explained",
						"HEIF is a file format that can hold images and other information. HEIC is a common extension for iPhone photos saved in that format. JPEG is widely accepted by forms, print services and older image viewers. A JPG file and a JPEG file use the same image format.",
					],
					[
						"Why renaming a file doesn’t work",
						"Changing “railway.heic” to “railway.jpg” changes the name but leaves the photo data untouched. The same viewer may still refuse to open it. A HEIC to JPG converter reads the picture and saves its pixels in JPEG format, so the receiving app can open the new copy.",
					],
				],
			},
			{
				id: "batch-conversion",
				link: "Batch",
				heading: "Convert HEIC to JPG in batches on Windows or Mac",
				lead: "When you copy iPhone photos to a computer, a folder may contain a mix of HEIC files and JPGs. Sort by file type first. Keep any existing JPGs aside and select the photos that still need conversion. You can work in a browser even if the file manager shows blank thumbnails.",
				points: [
					[
						"Start with one photo.",
						"On Windows, select your HEIC file in File Explorer. On a Mac, find the original in Finder. Drag it into the converter. Save the first JPG file and open it in the program you plan to use. If you cannot tell the files apart, open Properties on Windows or Get Info on a Mac. Check the file type. You can leave the HEIC original in its folder.",
					],
					[
						"Add the remaining photos.",
						"Choose Add photos and select the rest of the batch. You can convert up to 10 photos at a time, with a maximum of 25 MB each and 80 MB combined. Each photo must fit within 26 megapixels and 8,192 pixels per side.",
					],
					[
						"Review individual results.",
						"Click a filename to preview that photo. The quality setting applies to the batch. If a single portrait needs higher quality than the others, save that photo separately. A later change to Quality will process the entire list again, including that portrait.",
					],
					[
						"Download the ZIP.",
						"Before you download, check how many photos finished converting. Click Download ZIP and extract the folder. Open a landscape and a portrait to check their orientation. The combined results can total up to 100 MB.",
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
						"Select the failed row to read the error message. Make sure you have the full photo on your computer. If your iPhone photos are stored in the cloud, download the original file before trying again. Remove the failed item, save the other results and try the original on its own. Some HEIF files use an unsupported encoding.",
					],
					[
						"When photos have identical names",
						"Two phones can both produce a file called IMG_0001.HEIC. When you convert HEIC to JPG in a batch, the ZIP gives the second JPG file a number so you can keep both copies. Compare both photos before renaming them for a shared album.",
					],
				],
			},
			{
				id: "jpg-quality",
				link: "iPhone",
				heading: "How to convert HEIC to JPG on iPhone",
				lead: "If a website on your phone rejects a photo, open the converter in your browser and tap “Choose HEIC photos”. Pick the original from your photo library or Files. If the picker supplies a JPG automatically, check that copy first. It may already meet the site’s requirements.",
				points: [
					[
						"Find the saved copy.",
						"Tap Download JPG once the preview is ready. Check the browser’s download list or the Downloads folder in Files. The JPG file may appear there even if it does not appear in your camera roll.",
					],
					[
						"Fit a file size limit.",
						"For a form that accepts up to 150 KB, select Target size and enter 150. For a 1 MB limit enter 1000. The limit applies to each JPG, so check each row before downloading a ZIP. When a file is too large, allow resizing only if the form accepts smaller dimensions.",
					],
					[
						"Check fine detail.",
						"Use the 2.5× magnifier to check the railings and the small train windows. On your own photo, inspect faces, signs or lettering. If the details look soft, raise Quality slightly and check the new size before saving.",
					],
					[
						"Keep the HEIC original.",
						"The converter creates one still JPG file from each photo. If you want motion from a Live Photo, portrait depth or the original color information, keep the source in your photo library.",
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
						"HEIC often stores the same scene more efficiently than JPEG. Converting a photo for compatibility can increase its size, especially at high quality. Choose Target size to check the JPG against a limit during conversion. The converter works from the original HEIC each time you adjust the setting. You can change back to Quality to compare fine details before saving.",
					],
					[
						"How to save future iPhone photos as JPEG",
						"On a supported iPhone, open Settings, tap Camera, then Formats and choose Most Compatible. This changes how the camera saves new pictures. It does not convert HEIC files already in your library. For an existing photo, use the HEIC to JPG converter to make a sharing copy.",
					],
				],
			},
		],
		faq: [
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
				"Does this work with HEIF files?",
				"Yes, when the browser or local decoder supports the image inside the file. A HEIF container can hold different types of image data.",
			],
			[
				"Can I convert a Live Photo to JPG?",
				"You can convert the still HEIC image. The downloaded JPG will not include motion, audio or any additional frames.",
			],
		],
	},
};
