import crypto from 'node:crypto';

const USER_AGENT_TEMPLATE =
  'Mozilla/5.0 (%s) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/%d.0.0.0 Safari/537.36';
const DEFAULT_CHROMIUM_WEBGL_VERSION = 'WebGL 1.0 (OpenGL ES 2.0 Chromium)';
const CHROMIUM_ANGLE_RENDERER_TEMPLATE =
  'ANGLE (%s, %s Direct3D11 vs_5_0 ps_5_0, D3D11)Google Inc. (%s)';

const GRAPHIC_CARDS = [
  ['AMD', 'AMD Radeon 780M Graphics (0x000015BF)'],
  ['AMD', 'AMD Radeon RX 5700 (0x0000731F)'],
  ['AMD', 'AMD Radeon RX 6600 (0x000073FF)'],
  ['AMD', 'AMD Radeon RX 6750 XT (0x000073DF)'],
  ['AMD', 'AMD Radeon RX 6800 XT (0x000073BF)'],
  ['AMD', 'AMD Radeon(TM) Graphics (0x00001636)'],
  ['Intel', 'Intel(R) Arc(TM) A750 Graphics (0x000056A1)'],
  ['Intel', 'Intel(R) Iris(R) Xe Graphics (0x000046A6)'],
  ['Intel', 'Intel(R) UHD Graphics 630 (0x00003E92)'],
  ['Intel', 'Intel(R) UHD Graphics 770 (0x00004680)'],
  ['NVIDIA', 'NVIDIA GeForce GTX 1060 6GB (0x00001C03)'],
  ['NVIDIA', 'NVIDIA GeForce GTX 1660 SUPER (0x000021C4)'],
  ['NVIDIA', 'NVIDIA GeForce RTX 2060 (0x00001F08)'],
  ['NVIDIA', 'NVIDIA GeForce RTX 3060 (0x00002504)'],
  ['NVIDIA', 'NVIDIA GeForce RTX 3060 Ti (0x00002489)'],
  ['NVIDIA', 'NVIDIA GeForce RTX 3070 (0x00002484)'],
  ['NVIDIA', 'NVIDIA GeForce RTX 4060 Laptop GPU (0x000028A0)'],
  ['NVIDIA', 'NVIDIA GeForce RTX 4070 (0x00002786)'],
  ['NVIDIA', 'NVIDIA GeForce RTX 4070 SUPER (0x00002783)'],
  ['NVIDIA', 'NVIDIA GeForce RTX 4080 (0x00002704)'],
  ['NVIDIA', 'NVIDIA GeForce RTX 4090 (0x00002684)'],
];

/**
 * Matches PipePipeExtractor's utils.encodeToBase64SubString: base64 with trailing 2 chars trimmed.
 */
export function encodeToBase64SubString(raw) {
  const encoded = Buffer.from(raw, 'utf8').toString('base64');
  return encoded.slice(0, -2);
}

/**
 * Forges a consistent desktop Chrome/Windows device fingerprint (mirroring DeviceForger.java).
 */
export function forgeDevice() {
  const chromiumVersion = crypto.randomInt(130, 138);
  const [vendor, model] = GRAPHIC_CARDS[crypto.randomInt(0, GRAPHIC_CARDS.length)];
  const userAgent = USER_AGENT_TEMPLATE
    .replace('%s', 'Windows NT 10.0; Win64; x64')
    .replace('%d', String(chromiumVersion));
  const webGlVersion = DEFAULT_CHROMIUM_WEBGL_VERSION;
  const webGLRendererInfo = CHROMIUM_ANGLE_RENDERER_TEMPLATE
    .replace('%s', vendor)
    .replace('%s', model)
    .replace('%s', vendor);

  return {
    userAgent,
    webGlVersion,
    webGlVersionBase64: encodeToBase64SubString(webGlVersion),
    webGLRendererInfo,
    webGLRendererInfoBase64: encodeToBase64SubString(webGLRendererInfo),
    innerWidth: 1920 - 60 - crypto.randomInt(0, 60),
    innerHeight: 1080 - 90 - crypto.randomInt(0, 60),
    gpuVendor: vendor,
    gpuModel: model,
  };
}

let currentDevice = null;

export function requireRandomDevice() {
  if (!currentDevice) {
    currentDevice = forgeDevice();
  }
  return currentDevice;
}

export function regenerateRandomDevice() {
  currentDevice = forgeDevice();
  return currentDevice;
}

function getWh(width, height) {
  const rnd = crypto.randomInt(0, 114);
  return [2 * width + 2 * height + 3 * rnd, 4 * width - height + rnd, rnd];
}

function getOf(scrollTop, scrollLeft) {
  const rnd = crypto.randomInt(0, 514);
  return [3 * scrollTop + 2 * scrollLeft + rnd, 4 * scrollTop - 4 * scrollLeft + 2 * rnd, rnd];
}

/**
 * Builds Bilibili's dm_img_* fingerprint parameters (mirroring utils.getDmImgParams).
 */
export function getDmImgParams(device = requireRandomDevice()) {
  const wh = getWh(device.innerWidth, device.innerHeight);
  const of = getOf(0, 0);
  return {
    dm_img_list: '[]',
    dm_img_str: device.webGlVersionBase64,
    dm_cover_img_str: device.webGLRendererInfoBase64,
    dm_img_inter: JSON.stringify({ ds: [], wh, of }),
  };
}
