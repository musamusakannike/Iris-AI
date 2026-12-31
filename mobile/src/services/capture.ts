import type { CameraView } from 'expo-camera';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';

let lastCapture: Promise<unknown> = Promise.resolve();

const capture = async (camera: CameraView, maxSide: number): Promise<string> => {
  const photo = await camera.takePictureAsync({ quality: 0.8, shutterSound: false });
  if (!photo?.uri) throw new Error('Could not capture frame');

  const context = ImageManipulator.manipulate(photo.uri);
  if (Math.max(photo.width, photo.height) > maxSide) {
    context.resize(
      photo.width >= photo.height
        ? { width: maxSide, height: null }
        : { width: null, height: maxSide },
    );
  }
  const image = await context.renderAsync();
  try {
    const result = await image.saveAsync({
      base64: true,
      compress: 0.7,
      format: SaveFormat.JPEG,
    });
    if (!result.base64) throw new Error('Could not encode frame');
    return result.base64;
  } finally {
    // Free native image memory now; Live mode captures continuously
    image.release();
    context.release();
  }
};

/**
 * Take a photo shrunk so its longest side is at most maxSide, as base64 JPEG.
 * Full camera photos are several MB, which makes every answer slower.
 * Captures run one at a time because the camera cannot take two photos at once.
 */
export const captureFrame = (camera: CameraView, maxSide: number): Promise<string> => {
  const next = lastCapture.then(() => capture(camera, maxSide));
  lastCapture = next.catch(() => {});
  return next;
};
