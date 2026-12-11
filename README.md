# موقع تجهيز صورة البطاقة والرقم القومي

أداة صفحة واحدة للطلبة: تقصّ الصورة على الوش والكتفين، تحوّل الخلفية لأبيض، تجمّع صورة البطاقة في PDF،
وتسمّي الملفات `NAME_NATIONALID.jpg` و `NAME_CARDNUMBER.pdf`.

**كل حاجة بتحصل جوّه المتصفح.** مفيش سيرفر، مفيش رفع، مفيش تحليلات، ومفيش تخزين لبيانات الطالب.
أدوات التحليل (كشف الوش وفصل الخلفية) ملفات ثابتة جوّه الموقع نفسه وبتنزّل من نفس اللينك أول مرة بس.

## الملفات

```
index.html                 الصفحة كلها (HTML + CSS + JS)
sw.js                      كاش أوفلاين (اختياري، بيشتغل لوحده)
vendor/jszip.min.js        تجميع الـZIP
vendor/pdf-lib.min.js      بناء PDF من الصور
vendor/pdf.min.js          معاينة صفحات الـPDF
vendor/pdf.worker.min.js
vendor/vision_bundle.mjs   MediaPipe Tasks (كشف الوش + فصل الخلفية)
vendor/wasm/*.wasm         محرّك MediaPipe (SIMD + نسخة احتياطية)
models/*.tflite            الموديلات (BlazeFace + Selfie Segmenter)
```

## النشر على GitHub Pages (مجاني)

1. اعمل حساب على github.com (مجاني).
2. اعمل Repository جديد اسمه مثلًا `student-photo`، واختاره **Public**.
3. ارفع كل الملفات دي في الروت (index.html في أول مستوى، ومجلدات `vendor` و `models` معاه).
   من الويب: Add file → Upload files → اسحب الملفات والمجلدات → Commit.
4. Settings → Pages → Source: **Deploy from a branch** → Branch: `main` / folder `/ (root)` → Save.
5. استنى دقيقة، واللينك هيبقى: `https://USERNAME.github.io/student-photo/`

## بعد أي تعديل

عدّل `index.html` → ارفعه تاني (Upload files → Commit) → GitHub Pages بينشر التحديث لوحده في أقل من دقيقة.
لو عدّلت ملفات الكاش، غيّر رقم `CACHE` في `sw.js` عشان الزوار يشوفوا النسخة الجديدة.

## ملاحظات

- أول زيارة بتنزّل حوالي 11 ميجا (أدوات تحليل الصورة). بعد كده بتشتغل أوفلاين.
- لو الأدوات ما اشتغلتش (متصفح قديم أو الصفحة مفتوحة من ملف على الجهاز)، الموقع بيقول للطالب كده
  وبيسيبه ينزّل الصورة زي ما هي بدل ما يفشل.
