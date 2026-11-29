#!/usr/bin/env bash
# Set up face verification for signing: a Python environment with OpenCV and
# the YuNet + SFace models from opencv_zoo (checksums pinned).
#   scripts/setup-face.sh /opt/inktrace-face
# then in .env:
#   INKTRACE_FACE_PYTHON=<dir>/venv/bin/python
#   INKTRACE_FACE_MODELS=<dir>/models
set -euo pipefail
DIR="${1:?usage: setup-face.sh <install dir>}"
mkdir -p "$DIR/models"
cd "$DIR/models"
fetch() {
  local path="$1" sum="$2" name
  name="$(basename "$path")"
  [ -f "$name" ] || curl -fsSL --max-time 600 -o "$name" "https://github.com/opencv/opencv_zoo/raw/main/models/$path"
  echo "$sum  $name" | sha256sum -c -
}
fetch face_detection_yunet/face_detection_yunet_2023mar.onnx 8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4
fetch face_recognition_sface/face_recognition_sface_2021dec.onnx 0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79
cd "$DIR"
PKGS=("opencv-python-headless==4.10.0.84" "numpy<2")
if command -v uv >/dev/null || [ -x "$DIR/../uv/uv" ]; then
  UV=$(command -v uv || echo "$DIR/../uv/uv")
  [ -x venv/bin/python ] || "$UV" venv -q --python python3 venv
  "$UV" pip install -q --python venv/bin/python "${PKGS[@]}"
else
  # plain Python: python3 -m venv (Ubuntu: apt install python3-venv)
  [ -x venv/bin/python ] || python3 -m venv venv
  venv/bin/pip install -q --disable-pip-version-check "${PKGS[@]}"
fi
venv/bin/python -c "import cv2; assert hasattr(cv2, 'FaceDetectorYN'); print('face toolchain ready, OpenCV', cv2.__version__)"
