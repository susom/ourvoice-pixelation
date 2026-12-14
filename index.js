const fs = require('fs')
const { spawn } = require('child_process');
const path = require('path');
const vision = require('@google-cloud/vision');
const { Storage } = require('@google-cloud/storage');
const keyFilename = 'som-rit-ourvoice-cloud-storage-key.json';
const { projectId, finalBucketName } = process.env //Alter for local testing

let client, storage;

if (fs.existsSync(keyFilename)) {
    client = new vision.ImageAnnotatorClient({ keyFilename });
    storage = new Storage({ projectId, keyFilename });
} else {
    client = new vision.ImageAnnotatorClient();
    storage = new Storage({ projectId })
}

// --- ImageMagick helpers (replace gm) ---

/**
 * Spawn an ImageMagick command with an args array (no shell).
 * Resolves with stdout on exit code 0; rejects with stderr otherwise.
 */
function runMagick(cmd, args) {
    return new Promise((resolve, reject) => {
        const proc = spawn(cmd, args);
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', (d) => { stdout += d; });
        proc.stderr.on('data', (d) => { stderr += d; });
        proc.on('error', (err) => reject(err));
        proc.on('close', (code) => {
            if (code === 0) resolve(stdout);
            else reject(new Error(`${cmd} exited with code ${code}: ${stderr}`));
        });
    });
}

/**
 * Get image dimensions via `identify`.
 * Returns [width, height] as numbers.
 */
async function getSize(file) {
    const out = await runMagick('identify', ['-ping', '-format', '%w %h', file]);
    const [w, h] = out.trim().split(' ').map(Number);
    return [w, h];
}

/**
 * Blur rectangular regions in-place using `convert`.
 * Each region is {w, h, x, y}. Geometry string matches gm's format: WxH+X+Y.
 */
async function blurRegions(file, regions) {
    const args = [file];
    for (const r of regions) {
        args.push('-region', String(r.w) + 'x' + String(r.h) + '+' + String(r.x) + '+' + String(r.y));
        args.push('-blur', '0x24');
    }
    args.push(file);
    await runMagick('convert', args);
}

// One-time startup check: log ImageMagick version or a clear error
runMagick('convert', ['-version']).then((out) => {
    console.log('ImageMagick: ' + out.split('\n')[0]);
}).catch((err) => {
    console.error('ImageMagick is NOT available. convert -version failed:', err.message);
});

/**
 * HTTP Cloud Function.
 *
 * @param {Object} req Cloud Function request context.
 *                     More info: https://expressjs.com/en/api.html#req
 * @param {Object} res Cloud Function response context.
 *                     More info: https://expressjs.com/en/api.html#res
 */

exports.pixelateTrigger = async (file, context) => {
    if (file.name.includes('.jpg') || file.name.includes('.jpeg') || file.name.includes('.png')) {
        return await pixelate(file);
    } else {
        return null;
    }
}

const pixelate = async (file) => {
    var imageFile, encoded, tempFilePath;
    if (!file) { // For local testing
        tempFilePath = './licenseface.jpeg';
    } else { // triggered cloud fx
        tempFilePath = `/tmp/${path.parse(file.name).base}`;
        console.log(`attempting to save ${file.name} to ${tempFilePath} `)

        await storage.bucket('transform_ov_walk_files').file(file.name) //Save current file locally to VM temp dir
            .download({ destination: tempFilePath })
            .then(() => {
                console.log(`Finished download of ${file.name} to temp filepath in local VM :  ${tempFilePath}`);
            })
            .catch((err) => {
                console.log(`Error saving ${file.name} to temp`)
                console.log(err)
                return null;
            })
    }

    imageFile = fs.readFileSync(tempFilePath);
    encoded = Buffer.from(imageFile).toString('base64');

    const request = {
        image: { content: encoded },
        features: [
            { type: 'FACE_DETECTION', maxResults: '25' },
            { type: 'TEXT_DETECTION' },
            { type: 'OBJECT_LOCALIZATION' }
        ]
    };

    let [response] = await client.annotateImage(request); //Check if there are faces in the image

    // Collect face regions for blurring (used in both passes, mirroring original gm behavior)
    const faceRegions = [];

    if (response.faceAnnotations.length) {
        console.log(`faces detected in image ${tempFilePath}`);

        let faceCoordinates = response.faceAnnotations.map((e) => e.boundingPoly.vertices)
        let bottomLeft, bottomRight, topRight;

        for (let i in faceCoordinates) {
            bottomLeft = faceCoordinates[i][0] ?? null;
            bottomRight = faceCoordinates[i][1] ?? null;
            topRight = faceCoordinates[i][2] ?? null;

            faceRegions.push({
                w: bottomRight.x - bottomLeft.x,
                h: topRight.y - bottomRight.y,
                x: bottomLeft.x,
                y: bottomLeft.y
            });
        }

        try {
            await blurRegions(tempFilePath, faceRegions);
            console.log(`Successfully Blurred image: ${tempFilePath}`);
        } catch (err) {
            console.error('Failed to blur image.', err);
            throw err;
        }
    }

    let normalized = response.localizedObjectAnnotations.filter(e => e.name === 'License plate').map(e => e.boundingPoly.normalizedVertices)

    if (normalized.length) { //License plates detected
        console.log(`License plates detected in image ${tempFilePath}`);

        let size = await getSize(tempFilePath);

        const plateRegions = [];
        let bottomLeft, bottomRight, topRight;
        for (let i in normalized) {
            bottomLeft = normalized[i][0] ?? null;
            bottomRight = normalized[i][1] ?? null;
            topRight = normalized[i][2] ?? null;

            plateRegions.push({
                w: bottomRight.x * size[0] - bottomLeft.x * size[0],
                h: topRight.y * size[1] - bottomRight.y * size[1],
                x: bottomLeft.x * size[0],
                y: bottomLeft.y * size[1]
            });
        }

        // NOTE: The original gm code reused the same gm object for both passes, so the
        // plate pass re-applies the face regions AND the plate regions (double-blur of faces).
        // This is existing behavior and is intentionally preserved here; do NOT change in this PR.
        const allRegions = faceRegions.concat(plateRegions);

        try {
            await blurRegions(tempFilePath, allRegions);
            console.log(`Successfully Blurred license plates for: ${tempFilePath}`);
        } catch (err) {
            console.error('Failed to blur license plates.', err);
            throw err;
        }
    }


    // Upload to production bucket
    const options = {
        destination: file.name
    };

    try {
        await storage.bucket(finalBucketName).upload(tempFilePath, options)
        console.log(`Finished upload of ${tempFilePath} to ${options.destination}`);
    } catch (err) {
        console.log(`Unable to upload blurred image ${tempFilePath}, ${err}`)
        return null;
    }

    return fs.unlink(tempFilePath, (err) => {
        if (err)
            console.log(err);
        else
            console.log(`Deleted ${tempFilePath} successfully, exiting`)
    });
}
