#!/usr/bin/env python3
"""Download the in-browser speech runtime and models into the extension.

    python3 server/fetch_assets.py                       # Whisper tiny.en + base.en, Vosk small English
    python3 server/fetch_assets.py --whisper base.en small.en    # choose the Whisper models to bundle
    python3 server/fetch_assets.py --no-vosk

Everything is free and open source (Apache-2.0 / MIT). Each download is a pinned
release: the runtimes and the Vosk model are checked against a checksum, and the
Whisper models come from a fixed repository revision. The files are written to
extension/vendor and extension/models and shipped inside the extension, so the
browser never downloads code or models.
"""
import argparse
import base64
import hashlib
import io
import json
import re
import shutil
import sys
import tarfile
import time
import urllib.request
import zipfile
from pathlib import Path

EXT = Path(__file__).resolve().parent.parent / "extension"
NPM = {
    "transformers": ("https://registry.npmjs.org/@huggingface/transformers/-/transformers-3.8.1.tgz",
                     "tsTk4zVjImqdqjS8/AOZg2yNLd1z9S5v+7oUPpXaasDRwEDhB+xnglK1k5cad26lL5/ZIaeREgWWy0bs9y9pPA=="),
    "vosk": ("https://registry.npmjs.org/vosk-browser/-/vosk-browser-0.0.8.tgz",
             "df9MuChirUGKxP/+4k8tBV6hJOic8IRdJXv64+ET0Ue5CddOzLZINiHOWCka765gBzHJWNtQKgaYakS0FXZIJA=="),
}
RUNTIME = ["transformers.min.js", "ort-wasm-simd-threaded.jsep.mjs", "ort-wasm-simd-threaded.jsep.wasm"]
# Hugging Face revisions of the ONNX exports. The browser runtime does not detect
# the language, so only the English models are offered.
WHISPER = {"tiny.en": "79fb389fc764e7c395bd330e9531d9d32ada7049",
           "base.en": "95bf40a508535962c6483ead40270b2e32267508",
           "small.en": "fa16a75f5d91e83ecb6a2ccb690f14d91ef00ca4"}
WHISPER_FILES = ["config.json", "generation_config.json", "preprocessor_config.json", "tokenizer.json",
                 "tokenizer_config.json", "onnx/encoder_model_quantized.onnx",
                 "onnx/decoder_model_merged_quantized.onnx"]
VOSK = {"small-en-us-0.15": ("https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip",
                             "30f26242c4eb449f948e42cb302dd7a686cb29a3423a8367f99ff41780942498")}

# vosk-browser builds its bindings with `new Function`, which Manifest V3 forbids.
# Each declaration follows the original in the same scope and replaces it with
# Emscripten's own evaluation-free variants (its DYNAMIC_EXECUTION=0 code path).
VOSK_PATCHES = {"function heap32VectorToArray(": """
function createNamedFunction(name,body){return function(){"use strict";return body.apply(this,arguments)}}
function craftInvokerFunction(humanName,argTypes,classType,cppInvokerFunc,cppTargetFunc){
  var argCount=argTypes.length;
  if(argCount<2){throwBindingError("argTypes array size mismatch! Must at least get return value and 'this' types!")}
  var isClassMethodFunc=argTypes[1]!==null&&classType!==null;
  var needsDestructorStack=false;
  for(var i=1;i<argTypes.length;++i){
    if(argTypes[i]!==null&&argTypes[i].destructorFunction===undefined){needsDestructorStack=true;break}
  }
  var returns=argTypes[0].name!=="void";
  var expectedArgCount=argCount-2;
  return function(){
    if(arguments.length!==expectedArgCount){
      throwBindingError("function "+humanName+" called with "+arguments.length+" arguments, expected "+expectedArgCount+" args!")
    }
    var destructors=[],argsWired=new Array(expectedArgCount),invokerArgs=[cppTargetFunc],thisWired;
    if(isClassMethodFunc){thisWired=argTypes[1].toWireType(destructors,this);invokerArgs.push(thisWired)}
    for(var i=0;i<expectedArgCount;++i){
      argsWired[i]=argTypes[i+2].toWireType(destructors,arguments[i]);invokerArgs.push(argsWired[i])
    }
    var rv=cppInvokerFunc.apply(null,invokerArgs);
    if(needsDestructorStack){runDestructors(destructors)}
    else{
      for(var j=isClassMethodFunc?1:2;j<argTypes.length;j++){
        var param=j===1?thisWired:argsWired[j-2];
        if(argTypes[j].destructorFunction!==null){argTypes[j].destructorFunction(param)}
      }
    }
    if(returns){return argTypes[0].fromWireType(rv)}
  }
}
""", "function __emval_incref(": """
function __emval_get_method_caller(argCount,argTypes){
  var types=__emval_lookupTypes(argCount,argTypes);
  var retType=types[0];
  return __emval_addMethodCaller(function(handle,name,destructors,args){
    var values=new Array(argCount-1),offset=0;
    for(var i=0;i<argCount-1;++i){
      values[i]=types[i+1].readValueFromPointer(args+offset);offset+=types[i+1].argPackAdvance
    }
    var rv=handle[name].apply(handle,values);
    for(var j=0;j<argCount-1;++j){if(types[j+1].deleteObject){types[j+1].deleteObject(values[j])}}
    if(!retType.isVoid){return retType.toWireType(destructors,rv)}
  })
}
"""}
NOTICE = """Third-party files downloaded by server/fetch_assets.py

vendor/transformers.min.js, vendor/ort-wasm-simd-threaded.jsep.*
  Transformers.js 3.8.1 (Apache-2.0, Hugging Face) with ONNX Runtime Web (MIT, Microsoft).
vendor/vosk-worker.js
  vosk-browser 0.0.8 (Apache-2.0, Denis Treskunov / Ciaran O'Reilly), built from Vosk and Kaldi (Apache-2.0).
  Patched to run without dynamic code evaluation; see VOSK_PATCHES in server/fetch_assets.py.
models/whisper/*
  OpenAI Whisper (MIT) converted to ONNX at huggingface.co/Xenova (Apache-2.0).
models/vosk/*
  Vosk models from alphacephei.com/vosk/models (Apache-2.0).
"""


def download(url, check=None):
    """Return the bytes at url. check is ("sha512-base64" | "sha256-hex", value)."""
    print("  " + url, flush=True)
    request = urllib.request.Request(url, headers={"User-Agent": "fetch-assets"})
    with urllib.request.urlopen(request, timeout=120) as response:
        data = response.read()
    if check:
        kind, expected = check
        actual = (base64.b64encode(hashlib.sha512(data).digest()).decode() if kind == "sha512"
                  else hashlib.sha256(data).hexdigest())
        if actual != expected:
            sys.exit(f"Checksum mismatch for {url}\n  expected {expected}\n  received {actual}")
    return data


def package(name):
    url, integrity = NPM[name]
    return tarfile.open(fileobj=io.BytesIO(download(url, ("sha512", integrity))), mode="r:gz")


def runtime(vendor):
    if all((vendor / name).is_file() for name in RUNTIME):
        return
    print("Whisper runtime (Transformers.js, ONNX Runtime Web)")
    with package("transformers") as archive:
        for name in RUNTIME:
            (vendor / name).write_bytes(archive.extractfile("package/dist/" + name).read())


def vosk_runtime(vendor):
    if (vendor / "vosk-worker.js").is_file():
        return
    print("Vosk runtime (vosk-browser)")
    with package("vosk") as archive:
        bundle = archive.extractfile("package/dist/vosk.js").read().decode()
    encoded = max(re.findall(r"'([A-Za-z0-9+/=]{100000,})'", bundle), key=len)
    worker = base64.b64decode(encoded).decode()
    if (any(worker.count(anchor) != 1 for anchor in VOSK_PATCHES)
            or worker.count("new Function") != 1 or worker.count("new_(Function") != 2):
        sys.exit("vosk-browser changed. Update VOSK_PATCHES in fetch_assets.py.")
    for anchor, patch in VOSK_PATCHES.items():
        worker = worker.replace(anchor, patch + anchor)
    (vendor / "vosk-worker.js").write_text(worker, "utf-8")


def whisper_model(models, name):
    target = models / "whisper" / name
    if not all((target / f).is_file() for f in WHISPER_FILES):
        print(f"Whisper model {name}")
        base = f"https://huggingface.co/Xenova/whisper-{name}/resolve/{WHISPER[name]}/"
        for f in WHISPER_FILES:
            path = target / f
            if not path.is_file():
                path.parent.mkdir(parents=True, exist_ok=True)
                data = download(base + f)
                path.with_suffix(".part").write_bytes(data)
                path.with_suffix(".part").replace(path)
    return {"id": name, "bytes": sum((target / f).stat().st_size for f in WHISPER_FILES)}


def vosk_model(models, name):
    # vosk-browser reads a .tar.gz with one top-level directory.
    target = models / "vosk" / (name + ".tar.gz")
    if not target.is_file():
        print(f"Vosk model {name}")
        url, digest = VOSK[name]
        target.parent.mkdir(parents=True, exist_ok=True)
        part = target.with_suffix(".part")
        with zipfile.ZipFile(io.BytesIO(download(url, ("sha256", digest)))) as source, \
                tarfile.open(part, "w:gz", compresslevel=6) as archive:
            for item in source.infolist():
                info = tarfile.TarInfo(item.filename.rstrip("/"))
                info.mtime = time.mktime(item.date_time + (0, 0, -1))
                if item.is_dir():
                    info.type, info.mode = tarfile.DIRTYPE, 0o755
                    archive.addfile(info)
                else:
                    info.size, info.mode = item.file_size, 0o644
                    archive.addfile(info, source.open(item))
        part.replace(target)
    return {"id": name, "bytes": target.stat().st_size}


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--whisper", nargs="*", default=["tiny.en", "base.en"], choices=sorted(WHISPER), metavar="MODEL",
                        help="Whisper models to bundle: tiny.en, base.en, small.en (default: tiny.en base.en)")
    parser.add_argument("--vosk", nargs="*", default=["small-en-us-0.15"], choices=sorted(VOSK), metavar="MODEL",
                        help="Vosk models to bundle (default: small-en-us-0.15)")
    parser.add_argument("--no-vosk", action="store_true", help="Leave out Vosk")
    parser.add_argument("--clean", action="store_true", help="Delete downloaded files first")
    args = parser.parse_args()
    vendor, models = EXT / "vendor", EXT / "models"
    if args.clean:
        shutil.rmtree(vendor, ignore_errors=True)
        shutil.rmtree(models, ignore_errors=True)
    vendor.mkdir(exist_ok=True)
    models.mkdir(exist_ok=True)
    index = {"whisper": [], "vosk": []}
    if args.whisper:
        runtime(vendor)
        index["whisper"] = [whisper_model(models, name) for name in dict.fromkeys(args.whisper)]
    if args.vosk and not args.no_vosk:
        vosk_runtime(vendor)
        index["vosk"] = [vosk_model(models, name) for name in dict.fromkeys(args.vosk)]
    # Drop models that are no longer selected so the extension download stays small.
    for kind, keep in (("whisper", {m["id"] for m in index["whisper"]}),
                       ("vosk", {m["id"] + ".tar.gz" for m in index["vosk"]})):
        for path in (models / kind).glob("*") if (models / kind).is_dir() else ():
            if path.name not in keep:
                shutil.rmtree(path) if path.is_dir() else path.unlink()
    (vendor / "NOTICE.txt").write_text(NOTICE, "utf-8")
    (models / "index.json").write_text(json.dumps(index, indent=1) + "\n", "utf-8")
    total = sum(p.stat().st_size for d in (vendor, models) for p in d.rglob("*") if p.is_file())
    print(f"Ready: {', '.join('Whisper ' + m['id'] for m in index['whisper']) or 'no Whisper'}; "
          f"{', '.join('Vosk ' + m['id'] for m in index['vosk']) or 'no Vosk'} ({total / 1e6:.0f} MB)")


if __name__ == "__main__":
    main()
