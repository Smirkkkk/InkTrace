"""Face analysis for InkTrace signing (OpenCV YuNet detector + SFace recognizer).

    python face.py <image>   ->  one JSON object on stdout

Reports every detected face, and for the largest one an aligned 128-d
embedding plus simple quality measures (sharpness, brightness). Matching
against the enrolled face happens in the server; this script only reads
the image. Models: INKTRACE_FACE_MODELS (default: ./models next to this file).
"""
import json
import os
import sys

import cv2

MODELS = os.environ.get("INKTRACE_FACE_MODELS") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "models")
DETECTOR = os.path.join(MODELS, "face_detection_yunet_2023mar.onnx")
RECOGNIZER = os.path.join(MODELS, "face_recognition_sface_2021dec.onnx")


def main() -> None:
    cv2.setNumThreads(2)
    img = cv2.imread(sys.argv[1], cv2.IMREAD_COLOR)
    if img is None:
        print(json.dumps({"error": "unreadable"}))
        return
    h, w = img.shape[:2]
    if max(h, w) > 1280:
        k = 1280 / max(h, w)
        img = cv2.resize(img, (int(w * k), int(h * k)), interpolation=cv2.INTER_AREA)
        h, w = img.shape[:2]
    det = cv2.FaceDetectorYN.create(DETECTOR, "", (w, h), 0.7, 0.3, 50)
    _, faces = det.detect(img)
    faces = [] if faces is None else list(faces)
    out = {"width": w, "height": h, "faces": [{"box": [round(float(v), 1) for v in f[:4]], "score": round(float(f[14]), 4)} for f in faces]}
    if faces:
        best = max(faces, key=lambda f: float(f[2]) * float(f[3]))
        rec = cv2.FaceRecognizerSF.create(RECOGNIZER, "")
        crop = rec.alignCrop(img, best)
        out["embedding"] = [round(float(v), 6) for v in rec.feature(crop).flatten()]
        gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
        out["sharpness"] = round(float(cv2.Laplacian(gray, cv2.CV_64F).var()), 2)
        out["brightness"] = round(float(gray.mean()), 2)
    print(json.dumps(out))


if __name__ == "__main__":
    main()
