UVDoc (aplatissement IA) - FLOWIM Scan 2.5.2

Fichiers :
- UVDoc_grid.onnx (graphe, 243 Ko) : fourni.
- UVDoc_grid.onnx.data (poids, 31,6 Mo) : NON fourni dans le zip.
  SHA-256 : 3a58a04944e59578200d7b0ed02ccb3ade934e9d88efa21454fbb8b53fa40f02
  Source : https://huggingface.co/fredcallagan/uvdoc-grid-onnx (licence Apache 2.0)
  Sans rien faire, le serveur le télécharge seul au premier usage (api.php?action=uvdoc_model),
  vérifie l'empreinte et le garde dans private/data/models/. Pour un fonctionnement 100 % hors
  ligne, déposer le fichier ici : vendor/uvdoc/UVDoc_grid.onnx.data
- ort.wasm.min.js, ort-wasm-simd-threaded.js/.wasm : ONNX Runtime Web 1.30 (MIT, Microsoft).

UVDoc : Verhoeven, Magne, Sorkine-Hornung, "UVDoc: Neural Grid-based Document Unwarping",
SIGGRAPH Asia 2023 - https://github.com/tanguymagne/UVDoc (Apache 2.0).
