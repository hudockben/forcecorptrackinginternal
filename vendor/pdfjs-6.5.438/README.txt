pdf.js 6.5.438, as built by unpdf 3.1.0
=======================================

What this is
  The PDF engine of the Mathis file preview. mathis-preview.js loads it only
  when a PDF is opened, inside a hidden sandboxed frame that cannot reach the
  page or the sign-in; it draws pages to pictures and sends back only those.
  Nothing here runs in the app's own pages.

Source
  The npm package unpdf 3.1.0 (MIT), already a dependency of this app
  (package.json "unpdf": "^3.1.0"; package-lock.json resolves it to
  https://registry.npmjs.org/unpdf/-/unpdf-3.1.0.tgz with integrity
  sha512-QR8UEfSvfKoj6dJ94p9Ao91ozcyGQlUHwYs3/ev0fYXW++WMBo7KFQYQ9VAvnDzbx+WHeaf/ZsacUaUqnWfhYg==).
  Its dist/pdfjs.mjs is Mozilla's pdf.js 6.5.438 (Apache-2.0), bundled by
  unpdf with an in-thread worker and its image-decoder hook. The other .mjs
  files are the scan decoders (JBIG2 and JPEG 2000, each as wasm and as a
  plain-JavaScript fallback) that pdfjs-decoders.mjs imports only when a page
  needs one.

  Copied byte for byte, nothing edited, names kept (so the relative imports
  inside still work):
    node_modules/unpdf/dist/<the eight .mjs files below>  -> ./
    node_modules/unpdf/dist/licenses/*                    -> ./licenses/
    node_modules/unpdf/LICENSE                            -> ./LICENSE
  Not copied: dist/index.mjs, the .d.mts type files, and
  dist/pdfjs-decoders-workerd.mjs (for Cloudflare Workers only).

Licences
  LICENSE                          unpdf (MIT)
  licenses/LICENSE_PDFJS           pdf.js (Apache-2.0)
  licenses/LICENSE_PDFJS_JBIG2     pdf.js's JBIG2 decoder build (Apache-2.0)
  licenses/LICENSE_JBIG2           the PDFium JBIG2 decoder (BSD)
  licenses/LICENSE_PDFJS_OPENJPEG  pdf.js's JPEG 2000 decoder build (BSD)
  licenses/LICENSE_OPENJPEG        OpenJPEG (BSD 2-clause)
  licenses/LICENSE_PDFJS_QCMS      pdf.js's colour-management build (MIT)
  licenses/LICENSE_QCMS            qcms (MIT)
  licenses/LICENSE_BROTLI          Brotli (MIT)

How it is served
  As static files under /vendor/pdfjs-6.5.438/, with the headers vercel.json
  gives the modules (*.mjs) here: Access-Control-Allow-Origin * (the
  sandboxed frame has no origin of its own, so it may load these modules
  only with that header), Content-Type text/javascript, and a year's cache
  (the version is in the path). This file and the licences get the site's
  usual headers. A newer pdf.js goes in a folder of its own; keep this one
  for at least a release after, so a page left open for days still finds
  its engine.

SHA-256 of each file here
  Checked by scripts/test-mathis-preview-static.js. By hand, from this folder:
    grep -E '^[0-9a-f]{64}  ' README.txt | sha256sum -c

71fed547542efd4d7202ddfde9b0284aa0b96c2713a317e83f57a8fcf63c5a5a  pdfjs.mjs
c9ee552dc11f49d901dfbbedabccd44014d2b6d92c6221d2659bc12f37e5f16a  pdfjs-decoders.mjs
a1885f9127f91080d629b3e61cea6bbec6403376848c88f3b3cad6bef9e0590c  pdfjs-loader.mjs
9e768450618389bfda5bab38511219ae708fcdd7517699b0aea8d8a24b7e1a93  pdfjs-rolldown-runtime.mjs
d5002bd21ea8ebe5bc138dcfafc10306b9db67ca8c80d8504fd3401341bcda16  pdfjs-jbig2.mjs
b8a056270a0edbbb7b09a909f745162c9f813a7cec318de6c35216f61108a2aa  pdfjs-jbig2_nowasm_fallback.mjs
e57c90a29a1177acf5e5f5f44b458c48327bb4f23188f63d522e24f1fcb9f171  pdfjs-openjpeg.mjs
8e4cf37a05fbdda2e62200ea4600e1d666eeba0a31fe3192640279ad8f3ff081  pdfjs-openjpeg_nowasm_fallback.mjs
4a57080b8ecdb3a53ec678828121849ce5df877a99b1ad8d50e165d8a2aded1b  LICENSE
2a57418d6b10947fe0dfbec3a600269e2745136c125cbf15b256e5ae18af23cb  licenses/LICENSE_BROTLI
9e66b7f1b934a28b37f3bc4dac97915de1674271e79a0a88182a18ed9731b4d1  licenses/LICENSE_JBIG2
a6af136f3e15038a666b61f376612a07d9a4e48cb7c01adbf3e33b3f14ab49b6  licenses/LICENSE_OPENJPEG
0d542e0c8804e39aa7f37eb00da5a762149dc682d7829451287e11b938e94594  licenses/LICENSE_PDFJS
aad3cce09842e00e9e11ad5e8fef8cc02fbc3a3768fe2f007443b9cee37aaee5  licenses/LICENSE_PDFJS_JBIG2
717fc62da03292dbb4dd0c8280bd4ce7bb8550dcf31d772bc93455fb50313425  licenses/LICENSE_PDFJS_OPENJPEG
508a77d2e7b51d98adeed32648ad124b7b30241a8e70b2e72c99f92d8e5874d1  licenses/LICENSE_PDFJS_QCMS
36d847ae882f6574ebc72f56a4f354e4f104fde4a584373496482e97d52d31bc  licenses/LICENSE_QCMS
