# Granite Docling preflight

## Reopened trial on 2026-12-20

The [pinned repository](https://huggingface.co/ibm-granite/granite-docling-v2-500m/tree/5c755096c2bda47ca448794fb842f758dd959a58) contained no Python loader. Five smaller files matched their Git object IDs and byte sizes. The tokenizer and weights matched the published SHA-256 values. A second pass verified all seven local files against these SHA-256 pins before inference.

```text
model.safetensors eb24074394103f012c7286c221bcc44bd90724b1d0ee7a592efb205cdeac8338
tokenizer.json 15021f1dcf6a15acdd41da0894165be39af26e75ca96b0bcd9db9a444fa62461
config.json 95410800f2199a6df5b83199712888c8384690f658edc8b8014997a97371b4c9
generation_config.json a9841f04a9bdc454da2b014adabe9af0e2a8fa7b6a2672db28b61748628badc0
chat_template.jinja a4b0bf4348b014acca131da664d05b61e39d5dc8af980f1913846a57ccc6d289
processor_config.json cf36736a8c0cdc9cb2e357f293747d8d777e7b96b01c952e5eb569834ef259cd
tokenizer_config.json 3dbc3e8ffeec5820216ad7dbcf2aadb9c39e2d532ddc95d561693435df444924
```

Use CPython 3.12.3 on Windows x64. The host interpreter runs the read-only Nexus RapidOCR page engine with rapidocr-onnxruntime 1.4.4. Installed weights under `weights/rapidocr-ppocrv4/PP-OCRv4/` matched SWHL/RapidOCR revision `1cfba2e90fc938db55889873735088de210cc173`. The detection file SHA-256 is `d2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9` and the recognition file SHA-256 is `48fc40f24f6d2a207a2b1091d3437eb3cc3eb6b676dc3ef9c37384005483683b`. The local `weights/unlimited-ocr-3b/model-00001-of-000001.safetensors` matched baidu/Unlimited-OCR revision `07dea832e22aefee32ad281d4b80551282e1c168` with SHA-256 `2bc48a7a110061ea58fff65d3169367eebe3aee371ca6968dc2219c1b2855fc6`. Only an existing qualified product interpreter can run that optional reference after scoring.

The isolated Granite interpreter uses the following package versions and wheel sizes in bytes. The first dry run resolved 54 wheels but docling-core 2.48.4 lacked DocLang deserialization. The revised set resolved 63 packages totaling 3,546,283,547 bytes using the two official CUDA wheel URLs and PyPI. The environment retains pytz from the initial resolution. All installed wheels were hash pinned and `uv pip check` passed. A separate `uv pip compile` for Transformers 5.23.0 with `runtimes/ocr/requirements.txt` resolved 48 packages without a dependency conflict. No product packages changed.

```text
annotated-doc==0.0.7 5286
annotated-types==0.8.0 13427
anyio==4.16.0 134521
attrs==26.1.0 67548
certifi==2026.11.20 127913
charset-normalizer==3.5.3 214472
click==8.5.1 126163
colorama==0.4.6 25335
defusedxml==0.7.1 25604
doclang==0.11.0 127742
docling-core==2.110.0 371855
filelock==4.7.0 250968
fsspec==2026.9.0 221738
h11==0.16.0 37515
hf-xet==1.8.2 4147924
httpcore2==2.18.1 87299
httpx2==2.18.1 99428
huggingface-hub==2.8.0 874943
idna==3.22 70668
jinja2==3.1.6 134899
jsonref==1.1.0 9425
jsonschema-specifications==2025.9.1 18437
jsonschema==4.26.0 90630
latex2mathml==3.81.1 79159
lxml==6.2.1 4067467
markdown-it-py==4.4.0 100181
markupsafe==3.0.4 14303
mdurl==0.1.2 9979
mpmath==1.3.0 536198
networkx==3.7 2142205
numpy==2.5.5 12580189
packaging==26.4 140049
pandas==3.1.2 10679544
pillow==11.3.0 6986324
pydantic-core==2.50.5 2269672
pydantic-settings==2.16.4 85055
pydantic==2.14.4 494865
pygments==2.21.0 1250147
pypdfium2==4.30.0 2892098
python-dateutil==4.0.0 92853
python-dotenv==1.2.4 23266
pytz==2026.6 506321
pyyaml==6.0.5 154977
referencing==0.37.0 26766
regex==2026.12.19 285556
requests==2.34.2 73075
rich==15.0.0 310654
rpds-py==2026.9.1 222923
safetensors==0.8.0 355540
setuptools==84.2.1 876263
shellingham==1.5.4 9755
sympy==1.14.0 6299353
tabulate==0.10.0 39814
tokenizers==0.23.3 2872101
torch==2.8.0+cu128 3461384651
torchvision==0.23.0+cu128 7540039
tqdm==4.70.2 80326
transformers==5.23.0 13336114
truststore==0.10.5 19017
typer==0.27.3 123312
typing-extensions==4.16.0 45571
typing-inspection==0.4.5 14874
tzdata==2026.6 348210
urllib3==2.8.1 137362
```

## Measurements

Use identical PNG bytes for every arm. F1 and F2 recreate the [prior invoice and PDF](../../../../../archive/v1/v1.20/development/ocr-layout-bakeoff-2026-08.md). The generator used Pillow 12.2.0, ReportLab 5.0.0 and pypdfium2 5.11.0. Render each PDF at 144 DPI once. The [ground truth](ground-truth/) records the expected lines, cells, blocks and formulas. PNG SHA-256 values follow.

```text
C2 34091fd339e5ad61fb445e2bae5fa93b002c4fc88c33a2c8d79bb0ddccdc24de
F1 f2cd25f45736d1f29770ccddb4fd5246b9a15a063b45f52c2a37e73030b85634
F2 f32ac7c7c2ef757b6818182bfd4935493134a66768707e9e5fb688072fdb0528
T1 88cf8911f4b36f4f19fd093b92185673e07c43f5275c21f100409e6b2e7930a1
```

Run RapidOCR first, then Granite GPU and CPU with four CPU threads, bfloat16 on CUDA and float32 on CPU. Use the processor chat template, greedy decoding, 16,384 new tokens maximum and special tokens preserved. Run `<doclang>` on F1, F2, T1 and C2, then `<table>` on T1. Time load separately. Include preprocessing and decoding in per-page timing and synchronize CUDA. Disable remote code and network loading with `HF_HUB_OFFLINE=1` and `local_files_only=True`. Sample the inference process tree with `netstat -ano` every second. Require zero observed non-loopback connections. Sample device memory with nvidia-smi at 10 Hz from idle through model load and inference. Require a peak delta of at most 6,144 MiB. The 16 GB GPU only estimates fit on 8 GB. Require median CPU DocLang time at most 60 seconds per page.

Use DocLangDocDeserializer and export Markdown. For a conversion exception retain raw output and score OTSL separately. Empty or malformed output fails the page. Compare case-folded alphanumeric character multisets by summing the smaller count per character and dividing by the ground-truth character count. Ignore C2 formulas. Require Granite recall within two percentage points of RapidOCR or better on every page. Check all 24 T1 cells in their original rows and columns for both tasks. Require each normalized C2 block in sequence and separate maintainer confirmation. Record formulas without scoring them. A GPU memory failure ends that arm without a retry. Missing evidence or exceeding the two-hour, 2 GB model, 6 GB wheels or 15 GB extra disk limits results in HOLD. A measured failure with complete evidence is below bar. Only a complete pass qualifies as a candidate.

## Generator

SHA-256 of UTF-8 source with LF and one final newline is `3de76b4b7e0d0f213b967edff6d3c940c4d7c1ae0cc732222e18b435f6de23c0`.

```python
from pathlib import Path
import hashlib,json
from PIL import Image,ImageDraw,ImageFont
from reportlab.pdfgen import canvas
import pypdfium2 as pdf
out=Path('fixtures')
out.mkdir()
truth={
 'F1':{'lines':['INVOICE 10001','Item Qty Price','Widget A 2 12.00','Widget B 1 30.00','Total 54.00']},
 'F2':{'lines':['Digital PDF table','Name Qty']},
 'T1':{'grid':[['Item','Qty','Unit','Amount'],['Pens','3','2.00','6.00'],['Paper','4','3.00','12.00'],['Clips','5','1.00','5.00'],['Folders','2','4.00','8.00'],['Tape','1','5.00','5.00']]},
 'C2':{'blocks':['Morning report','North winds eased.','Rain ended at noon.','Evening report','South winds rose.','Clouds cleared late.'],'formulas':['x = 2 + 3','y = 7 - 4']}}
img=Image.new('RGB',(800,400),'white')
draw=ImageDraw.Draw(img)
font=ImageFont.truetype('arial.ttf',30)
draw.text((38,22),truth['F1']['lines'][0],fill='black',font=font)
for i,row in enumerate([['Item','Qty','Price'],['Widget A','2','12.00'],['Widget B','1','30.00'],['Total','','54.00']]):
 for x,word in zip([38,390,580],row):
  draw.text((x,100+65*i),word,fill='black',font=font)
img.save(out/'F1.png')
for key in ['F2','T1','C2']:
 path=out/(key+'.pdf')
 page=canvas.Canvas(str(path),pagesize=(500,330),invariant=1,pdfVersion=(1,4))
 page.setFont('Helvetica',16)
 if key=='F2':
  for i,line in enumerate(truth[key]['lines']):page.drawString(40,275-40*i,line)
 if key=='T1':
  for i,row in enumerate(truth[key]['grid']):
   for j,cell in enumerate(row):
    page.rect(30+110*j,250-40*i,110,40)
    page.drawString(38+110*j,263-40*i,cell)
 if key=='C2':
  for j,x in enumerate([20,270]):
   for i,line in enumerate(truth[key]['blocks'][3*j:3*j+3]):
    page.drawString(x,275-45*i,line)
   page.drawString(x,135,truth[key]['formulas'][j])
 page.showPage()
 page.save()
 with pdf.PdfDocument(str(path)) as doc:
  doc[0].render(scale=2).to_pil().save(out/(key+'.png'))
for k,v in truth.items():
 (out/(k+'.json')).write_bytes((json.dumps(v,indent=2)+'\n').encode())
 print(k,hashlib.sha256((out/(k+'.png')).read_bytes()).hexdigest())
```


## Pinned metadata on 2026-12-19

The [500M card](https://huggingface.co/ibm-granite/granite-docling-v2-500m) describes DocLang output. The [repository](https://huggingface.co/ibm-granite/granite-docling-v2-500m/tree/5c755096c2bda47ca448794fb842f758dd959a58) at revision `5c755096c2bda47ca448794fb842f758dd959a58` lists no Python files. This alone cannot establish safe loading.

| File | Bytes | Published SHA-256 |
|---|---:|---|
| model.safetensors | 1153217716 | eb24074394103f012c7286c221bcc44bd90724b1d0ee7a592efb205cdeac8338 |
| tokenizer.json | 13385514 | 15021f1dcf6a15acdd41da0894165be39af26e75ca96b0bcd9db9a444fa62461 |

The metadata supplied no SHA-256 for `chat_template.jinja`, `config.json`, `generation_config.json`, `processor_config.json` or `tokenizer_config.json`. Other entries are .gitattributes, README.md, model.sig, docling_technical_report_p1.png and four images under assets (accuracy_vs_speed_v4.png, doclang.png, granite_docling_v2.png and prompts.png). No artifact bytes were obtained to verify the digests independently.

## Stop condition

HOLD at the digest prerequisite. No wheel resolution, installation, fixture generation or inference took place. The [earlier bake-off](../../../../../archive/v1/v1.20/development/ocr-layout-bakeoff-2026-08.md) does not establish current baseline availability. No current baseline revision, digest or interpreter was qualified.

Reopen with complete verified file identities, pinned Windows dependencies and a qualified RapidOCR baseline. Retain the 2 GB weight, 6 GB wheel, 15 GB disk and two-hour limits. Freeze identical inputs for F1, F2, T1 and C2 before inference. Score table structure, reading order, recall and resources separately. Unlimited-OCR remains optional and outside the timed comparison.
