// ── Pseudo Effect Maker (host side) ───────────────────────────────────────────
// The panel (js/pseudo_effect.js + js/pseudo_effect_ffx.js) either generates an .ffx animation preset
// carrying a custom pseudo-effect definition (applied by lineup_pseudoEffectApply), or asks for plain
// Expression Controls (lineup_pseudoEffectApplySeparate). In "replace" mode both move values,
// keyframes and expressions over from what was loaded (a layer's Expression Controls, or one pseudo
// effect), rewire expressions that referenced the originals, and remove them. Included from host.jsx.
// ES3 only (no forEach/indexOf on arrays), and no chained ternaries — they misbehave in ExtendScript.

var PEM_CONTROL_TYPES = {
    "ADBE Slider Control":   "slider",
    "ADBE Angle Control":    "angle",
    "ADBE Checkbox Control": "checkbox",
    "ADBE Color Control":    "color",
    "ADBE Point Control":    "point",
    "ADBE Point3D Control":  "point3d",
    "ADBE Dropdown Control": "popup",
    "ADBE Layer Control":    "layer"
};
var PEM_CONTROL_MATCH = {
    slider: "ADBE Slider Control", angle: "ADBE Angle Control", checkbox: "ADBE Checkbox Control",
    color: "ADBE Color Control", point: "ADBE Point Control", point3d: "ADBE Point3D Control",
    popup: "ADBE Dropdown Control", layer: "ADBE Layer Control"
};
// The (English) name of each Expression Control's one parameter, used when rewiring expressions.
var PEM_CONTROL_PARAM = {
    slider: "Slider", angle: "Angle", checkbox: "Checkbox", color: "Color",
    point: "Point", point3d: "3D Point", popup: "Menu", layer: "Layer"
};

function pem_isPseudo(fx) { return String(fx.matchName).indexOf("Pseudo/") === 0; }

function pem_layerSize(comp, layer) {
    var w = comp.width, h = comp.height;
    try { if (layer.width) { w = layer.width; h = layer.height; } } catch (e) {}
    return { w: w, h: h };
}

function pem_valueNow(comp, prop) {
    try { return prop.valueAtTime(comp.time, true); } catch (e) { return prop.value; }
}

// Best guess at a pseudo-effect parameter's control type from what scripting exposes. Only used for
// pseudo effects the panel didn't build itself (its own are restored exactly from its library).
function pem_guessType(prop, value) {
    var t = prop.propertyValueType;
    if (t === PropertyValueType.COLOR) return "color";
    if (t === PropertyValueType.TwoD_SPATIAL || t === PropertyValueType.TwoD) return "point";
    if (t === PropertyValueType.ThreeD_SPATIAL || t === PropertyValueType.ThreeD) return "point3d";
    if (t === PropertyValueType.LAYER_INDEX) return "layer";
    if (t !== PropertyValueType.OneD) return null;
    try { if (prop.isDropdownEffect) return "popup"; } catch (e1) {}
    var units = "";
    try { units = String(prop.unitsText); } catch (e2) {}
    if (/degree/i.test(units)) return "angle";
    var hasMin = false, hasMax = false, mn = 0, mx = 0;
    try { hasMin = prop.hasMin; hasMax = prop.hasMax; if (hasMin) mn = prop.minValue; if (hasMax) mx = prop.maxValue; } catch (e3) {}
    if (hasMin && hasMax && mn === 0 && mx === 1 && (value === 0 || value === 1)) return "checkbox";
    if (hasMin && hasMax && mn === 1 && mx >= 2 && mx <= 64 && mx % 1 === 0 && value % 1 === 0) return "popup";
    return "slider";
}

// Reads what the panel's "From Layer" should load from the single selected layer:
//   • a selected pseudo effect (or the layer's only effect, if that's a pseudo effect) →
//       { kind: "pseudo", fxIndex, fxName, fxMatch, params: [{ propIndex, match, name, type, value, ... }] }
//   • otherwise its Expression Controls (only the selected effects, if any are selected) →
//       { kind: "controls", controls: [{ fxIndex, fxName, type, value, count }], skipped }
function lineup_pseudoEffectReadControls() {
    try {
        var comp = app.project.activeItem;
        if (!(comp && comp instanceof CompItem)) return "ERROR: No active composition.";
        var layers = comp.selectedLayers;
        if (!layers || layers.length !== 1) return "ERROR: Select one layer that has a pseudo effect or Expression Controls.";
        var layer = layers[0];
        var parade = layer.property("ADBE Effect Parade");
        if (!parade || parade.numProperties === 0) return "ERROR: The selected layer has no effects.";

        var anyPicked = false, i, fx, pseudoFx = null, nControls = 0, nPseudo = 0;
        for (i = 1; i <= parade.numProperties; i++) {
            fx = parade.property(i);
            if (fx.selected) {
                anyPicked = true;
                if (!pseudoFx && pem_isPseudo(fx)) pseudoFx = fx;
            }
            if (PEM_CONTROL_TYPES[fx.matchName]) nControls++;
            if (pem_isPseudo(fx)) nPseudo++;
        }
        if (!pseudoFx && !anyPicked && nControls === 0 && nPseudo === 1) {
            for (i = 1; i <= parade.numProperties; i++) if (pem_isPseudo(parade.property(i))) { pseudoFx = parade.property(i); break; }
        }

        var size = pem_layerSize(comp, layer);
        var base = { compId: comp.id, layerIndex: layer.index, layerName: layer.name, width: size.w, height: size.h };

        if (pseudoFx) {
            var params = [];
            for (i = 1; i <= pseudoFx.numProperties; i++) {
                var p = pseudoFx.property(i);
                if (p.propertyType !== PropertyType.PROPERTY) continue;
                var v = null;
                if (p.propertyValueType !== PropertyValueType.NO_VALUE && p.propertyValueType !== PropertyValueType.LAYER_INDEX) v = pem_valueNow(comp, p);
                var type = pem_guessType(p, v);
                if (!type) continue;
                var rec = { propIndex: i, match: p.matchName, name: p.name, type: type, value: v };
                try { rec.hasMin = p.hasMin; rec.hasMax = p.hasMax; if (p.hasMin) rec.min = p.minValue; if (p.hasMax) rec.max = p.maxValue; } catch (e0) {}
                if (type === "popup" && rec.hasMax) rec.count = rec.max;
                params.push(rec);
            }
            if (params.length === 0) return "ERROR: Couldn't read any controls from \"" + pseudoFx.name + "\".";
            base.kind = "pseudo";
            base.fxIndex = pseudoFx.propertyIndex;
            base.fxName = pseudoFx.name;
            base.fxMatch = pseudoFx.matchName;
            base.params = params;
            return JSON.stringify(base);
        }

        var out = [], skipped = 0;
        for (i = 1; i <= parade.numProperties; i++) {
            fx = parade.property(i);
            if (anyPicked && !fx.selected) continue;
            var ctype = PEM_CONTROL_TYPES[fx.matchName];
            if (!ctype) { skipped++; continue; }
            var prop = fx.property(1);
            var crec = { fxIndex: i, fxName: fx.name, type: ctype, numKeys: prop.numKeys, hasExpr: prop.expression !== "" };
            if (ctype !== "layer") crec.value = pem_valueNow(comp, prop);
            if (ctype === "popup") {
                crec.count = 0;
                try { if (prop.hasMax) crec.count = prop.maxValue; } catch (e2) {}
            }
            out.push(crec);
        }
        if (out.length === 0) return "ERROR: No pseudo effect or Expression Controls found on \"" + layer.name + "\".";
        base.kind = "controls";
        base.controls = out;
        base.skipped = skipped;
        return JSON.stringify(base);
    } catch (err) {
        return "ERROR: " + err.toString();
    }
}

function pem_findEffectByMatch(layer, matchName) {
    var parade = layer.property("ADBE Effect Parade");
    for (var j = parade.numProperties; j >= 1; j--) {
        if (parade.property(j).matchName === matchName) return parade.property(j);
    }
    return null;
}

// Copies keyframes (with easing/interpolation), the static value and the expression. Returns the
// number of keyframes copied.
function pem_copyProperty(sp, dp) {
    var n = sp.numKeys, k, idx;
    if (n > 0) {
        for (k = 1; k <= n; k++) dp.setValueAtTime(sp.keyTime(k), sp.keyValue(k));
        for (k = 1; k <= n; k++) {
            idx = dp.nearestKeyIndex(sp.keyTime(k));
            try { dp.setInterpolationTypeAtKey(idx, sp.keyInInterpolationType(k), sp.keyOutInterpolationType(k)); } catch (e1) {}
            try { dp.setTemporalEaseAtKey(idx, sp.keyInTemporalEase(k), sp.keyOutTemporalEase(k)); } catch (e2) {}
            try { dp.setTemporalContinuousAtKey(idx, sp.keyTemporalContinuous(k)); } catch (e3) {}
            try { dp.setTemporalAutoBezierAtKey(idx, sp.keyTemporalAutoBezier(k)); } catch (e4) {}
            if (sp.isSpatial && dp.isSpatial) {
                try { dp.setSpatialTangentsAtKey(idx, sp.keyInSpatialTangent(k), sp.keyOutSpatialTangent(k)); } catch (e5) {}
                try { dp.setSpatialContinuousAtKey(idx, sp.keySpatialContinuous(k)); } catch (e6) {}
                try { dp.setSpatialAutoBezierAtKey(idx, sp.keySpatialAutoBezier(k)); } catch (e7) {}
                try { if (sp.keyRoving(k)) dp.setRovingAtKey(idx, true); } catch (e8) {}
            }
        }
    } else {
        try { dp.setValue(sp.valueAtTime(0, true)); } catch (e9) { try { dp.setValue(sp.value); } catch (e10) {} }
    }
    if (sp.expression !== "") {
        try {
            dp.expression = sp.expression;
            dp.expressionEnabled = sp.expressionEnabled;
        } catch (e11) {}
    }
    return n;
}

function pem_escapeExprString(s) { return String(s).replace(/\\/g, "\\\\").replace(/"/g, "\\\""); }
function pem_unquote(tok) {
    var c = tok.charAt(0);
    if (c === "\"" || c === "'") return tok.substring(1, tok.length - 1).replace(/\\(.)/g, "$1");
    return tok;
}

// Rewrite map, filled while copying (before anything is removed or renamed):
//   map[oldEffectName] = { any: target }                      — an Expression Control: effect("Old")
//                                                              with any (or no) accessor
//                     or { params: { "n:Name"|"i:3"|"m:Pseudo/…-0003": target } } — a pseudo effect:
//                                                              only effect("Old")(<that param>)
// target = { fx: <new effect name, filled in once final>, param: <new param name> }.
function pem_addRewrite(map, srcFx, srcProp, target) {
    var key = "e:" + srcFx.name;
    if (PEM_CONTROL_TYPES[srcFx.matchName]) { map[key] = { any: target }; return; }
    if (!map[key]) map[key] = { params: {} };
    if (!map[key].params) return;
    map[key].params["n:" + srcProp.name] = target;
    map[key].params["i:" + srcProp.propertyIndex] = target;
    map[key].params["m:" + srcProp.matchName] = target;
}

// One pass over every expression in the project that can mean the source layer — ones living on it,
// or naming it via layer("Name") anywhere in their text (which also covers the common
// `var c = thisComp.layer("Name"); c.effect(...)` pattern) — rewriting effect("Old")(param) /
// effect("Old").param(param) references per the map. Single pass, so renames can't chain.
// References made by layer index or other indirection are left alone.
function pem_rewriteExpressions(srcComp, srcLayer, map) {
    var any = false, k;
    for (k in map) { if (map.hasOwnProperty(k)) { any = true; break; } }
    if (!any) return 0;
    var STR = "(?:\"(?:[^\"\\\\]|\\\\.)*\"|'(?:[^'\\\\]|\\\\.)*')";
    var RE = new RegExp("effect\\(\\s*(" + STR + ")\\s*\\)(?:\\s*\\(\\s*(" + STR + "|\\d+)\\s*\\)|\\.param\\(\\s*(" + STR + "|\\d+)\\s*\\))?", "g");

    function lookup(entry, acc) {
        if (entry.any) return entry.any;
        if (!acc) return null;
        if (/^\d+$/.test(acc)) return entry.params["i:" + acc] || null;
        var name = pem_unquote(acc);
        return entry.params["n:" + name] || entry.params["m:" + name] || null;
    }
    function replacer(m, fxTok, acc1, acc2) {
        var entry = map["e:" + pem_unquote(fxTok)];
        if (!entry) return m;
        var t = lookup(entry, acc1 || acc2 || "");
        if (!t || !t.fx) return m;
        return "effect(\"" + pem_escapeExprString(t.fx) + "\")(\"" + pem_escapeExprString(t.param) + "\")";
    }

    var refA = "layer(\"" + srcLayer.name + "\")", refB = "layer('" + srcLayer.name + "')";
    var srcCompId = srcComp.id, srcIndex = srcLayer.index, count = 0;

    function visit(group, onSource) {
        var np = 0;
        try { np = group.numProperties; } catch (e) { return; }
        for (var i = 1; i <= np; i++) {
            var p = null;
            try { p = group.property(i); } catch (e1) { continue; }
            if (!p) continue;
            if (p.propertyType === PropertyType.PROPERTY) {
                var txt = "";
                try { if (p.canSetExpression) txt = p.expression; } catch (e2) {}
                if (!txt || txt.indexOf("effect") < 0) continue;
                if (!onSource && txt.indexOf(refA) < 0 && txt.indexOf(refB) < 0) continue;
                var out = txt.replace(RE, replacer);
                if (out !== txt) {
                    try { p.expression = out; count++; } catch (e3) {}
                }
            } else {
                visit(p, onSource);
            }
        }
    }

    for (var it = 1; it <= app.project.numItems; it++) {
        var item = app.project.item(it);
        if (!(item instanceof CompItem)) continue;
        for (var li = 1; li <= item.numLayers; li++) {
            visit(item.layer(li), item.id === srcCompId && li === srcIndex);
        }
    }
    return count;
}

// Resolves the layers to work on: the loaded source layer in replace mode, else the selected layers.
// Returns { comp, targets } or an "ERROR: ..." string.
function pem_resolveTargets(P) {
    var comp, targets = [], i;
    if (P.replace && P.source) {
        comp = app.project.itemByID(P.source.compId);
        if (!(comp && comp instanceof CompItem)) return "ERROR: The source comp no longer exists — load from the layer again.";
        var L = null;
        try { L = comp.layer(P.source.layerIndex); } catch (e1) {}
        if (!L || L.name !== P.source.layerName) {
            L = null;
            for (i = 1; i <= comp.numLayers; i++) {
                if (comp.layer(i).name === P.source.layerName) { L = comp.layer(i); break; }
            }
        }
        if (!L) return "ERROR: Couldn't find layer \"" + P.source.layerName + "\" — load from it again.";
        targets.push(L);
    } else {
        comp = app.project.activeItem;
        if (!(comp && comp instanceof CompItem)) return "ERROR: No active composition.";
        var sel = comp.selectedLayers;
        for (i = 0; i < sel.length; i++) {
            if (sel[i] instanceof AVLayer) targets.push(sel[i]);
        }
        if (targets.length === 0) return "ERROR: Select at least one layer (not a camera or light).";
    }
    return { comp: comp, targets: targets };
}

// Finds a binding's source on the layer: { fx, prop }. b = { fxIndex, fxName, srcParam? } — srcParam
// (a param matchname or index) picks a parameter of a pseudo effect; without it, the effect is an
// Expression Control and its one parameter is the source.
function pem_resolveSource(layer, b) {
    var parade = layer.property("ADBE Effect Parade"), fx = null, prop = null;
    try { fx = parade.property(b.fxIndex); } catch (e1) {}
    if (!fx || fx.name !== b.fxName) {
        fx = null;
        try { fx = parade.property(b.fxName); } catch (e2) {}
    }
    if (!fx) return null;
    if (b.srcParam !== undefined && b.srcParam !== null) {
        try { prop = fx.property(b.srcParam); } catch (e3) {}
    } else if (PEM_CONTROL_TYPES[fx.matchName]) {
        prop = fx.property(1);
    }
    if (!prop) return null;
    return { fx: fx, prop: prop };
}

function pem_removeDescending(parade, idxList) {
    idxList.sort(function (a, c) { return c - a; });
    var n = 0;
    for (var i = 0; i < idxList.length; i++) {
        try { parade.property(idxList[i]).remove(); n++; } catch (e) {}
    }
    return n;
}

// payloadJson: { matchname, effectName, replace, source: { kind, compId, layerIndex, layerName },
//                bindings: [{ fxIndex, fxName, srcParam?, paramMatch, paramName }] }
// Returns JSON { applied, targets, effectName, moved, keys, expressions, removed } or "ERROR: ...".
function lineup_pseudoEffectApply(ffxPath, payloadJson) {
    var undoOpen = false;
    try {
        var preset = new File(ffxPath);
        if (!preset.exists) return "ERROR: The generated preset file is missing.";
        var P;
        try { P = JSON.parse(payloadJson); } catch (e0) { return "ERROR: Invalid payload."; }

        var R = pem_resolveTargets(P);
        if (typeof R === "string") return R;
        var comp = R.comp, targets = R.targets, i;

        app.beginUndoGroup("Pseudo Effect Maker");
        undoOpen = true;

        // applyPreset applies to the comp's *selected* layers, so select exactly the targets for the
        // call, then put the user's selection back.
        if (app.project.activeItem !== comp) { try { comp.openInViewer(); } catch (e2) {} }
        var prevSel = comp.selectedLayers, restore = [];
        for (i = 0; i < prevSel.length; i++) restore.push(prevSel[i]);
        for (i = 0; i < restore.length; i++) restore[i].selected = false;
        for (i = 0; i < targets.length; i++) targets[i].selected = true;
        targets[0].applyPreset(preset);
        var nowSel = comp.selectedLayers;
        for (i = 0; i < nowSel.length; i++) nowSel[i].selected = false;
        for (i = 0; i < restore.length; i++) { try { restore[i].selected = true; } catch (e3) {} }

        var applied = 0, effectName = "";
        for (i = 0; i < targets.length; i++) {
            var fx = pem_findEffectByMatch(targets[i], P.matchname);
            if (fx) { applied++; effectName = fx.name; }
        }
        if (applied === 0) {
            app.endUndoGroup(); undoOpen = false;
            return "ERROR: After Effects didn't add the effect. Try Export Preset and apply it manually.";
        }

        var result = { applied: applied, targets: targets.length, effectName: effectName,
                       moved: 0, keys: 0, expressions: 0, removed: 0 };

        if (P.replace && P.bindings && P.bindings.length) {
            var layer = targets[0];
            var map = {}, finals = [], removeIdx = [], seenIdx = {};
            for (i = 0; i < P.bindings.length; i++) {
                var b = P.bindings[i];
                // Re-resolve every time: adding/changing properties can invalidate earlier references.
                var s = pem_resolveSource(layer, b);
                if (!s) continue;
                var newFx = pem_findEffectByMatch(layer, P.matchname);
                var dp = null;
                try { dp = newFx.property(b.paramMatch); } catch (e6) {}
                if (!dp) { try { dp = newFx.property(b.paramName); } catch (e7) {} }
                if (!dp) continue;
                var target = { fx: null, param: b.paramName };
                pem_addRewrite(map, s.fx, s.prop, target);
                finals.push(target);
                var srcIdx = s.fx.propertyIndex;
                result.keys += pem_copyProperty(s.prop, dp);
                if (!seenIdx[srcIdx]) { seenIdx[srcIdx] = true; removeIdx.push(srcIdx); }
                result.moved++;
            }

            var parade = layer.property("ADBE Effect Parade");
            var firstIdx = 0;
            for (i = 0; i < removeIdx.length; i++) if (!firstIdx || removeIdx[i] < firstIdx) firstIdx = removeIdx[i];
            result.removed = pem_removeDescending(parade, removeIdx);
            var placed = pem_findEffectByMatch(layer, P.matchname);
            // Put the new effect where the first original used to be, and give it the intended name
            // (AE appended " 2" if an original had the same name while both existed).
            try { if (placed && firstIdx && placed.propertyIndex > firstIdx) placed.moveTo(firstIdx); } catch (e9) {}
            placed = pem_findEffectByMatch(layer, P.matchname);
            if (placed && P.effectName && placed.name !== P.effectName) { try { placed.name = P.effectName; } catch (e10) {} }
            if (placed) result.effectName = placed.name;
            for (i = 0; i < finals.length; i++) finals[i].fx = result.effectName;
            result.expressions = pem_rewriteExpressions(comp, layer, map);
        }

        app.endUndoGroup();
        undoOpen = false;
        return JSON.stringify(result);
    } catch (err) {
        if (undoOpen) { try { app.endUndoGroup(); } catch (e) {} }
        return "ERROR: " + err.toString();
    }
}

// Sets a freshly added Expression Control's value from the panel's default.
function pem_setControlDefault(dp, c, size) {
    var v = null;
    if (c.type === "point" && c.pct) v = [c.pct[0] * size.w / 100, c.pct[1] * size.h / 100];
    else if (c.type === "point3d" && c.pct) v = [c.pct[0] * size.w / 100, c.pct[1] * size.h / 100, c.pct[2] * size.w / 100];
    else if (c.type !== "layer" && c.value !== undefined && c.value !== null) v = c.value;
    if (v !== null) { try { dp.setValue(v); } catch (e) {} }
}

// payloadJson: { replace, source: { kind, compId, layerIndex, layerName },
//                controls: [{ type, name, value?, pct?, options?, src?: { fxIndex, fxName, srcParam? } }] }
// Adds each control as its own Expression Control on every target layer. In replace mode (one
// layer), each control takes over its source's value/keys/expression, expressions are rewired to
// effect("<name>")("<Slider|Angle|…>"), the originals are removed and the new controls take their place.
// Returns JSON { applied, added, moved, keys, expressions, removed, menuFailed } or "ERROR: ...".
function lineup_pseudoEffectApplySeparate(payloadJson) {
    var undoOpen = false;
    try {
        var P;
        try { P = JSON.parse(payloadJson); } catch (e0) { return "ERROR: Invalid payload."; }
        var R = pem_resolveTargets(P);
        if (typeof R === "string") return R;
        var comp = R.comp, targets = R.targets, C = P.controls, n = C.length, i, k;
        if (!n) return "ERROR: Nothing to add.";

        app.beginUndoGroup("Pseudo Effect Maker");
        undoOpen = true;

        var result = { applied: 0, added: 0, moved: 0, keys: 0, expressions: 0, removed: 0, menuFailed: false };
        var map = {}, removeIdx = [], seenIdx = {}, targetsByK = [];

        for (i = 0; i < targets.length; i++) {
            var L = targets[i], size = pem_layerSize(comp, L);
            var base = L.property("ADBE Effect Parade").numProperties;
            for (k = 0; k < n; k++) {
                var c = C[k];
                var parade = L.property("ADBE Effect Parade");
                var fx = parade.addProperty(PEM_CONTROL_MATCH[c.type]);
                try { fx.name = c.name; } catch (e1) {}
                var idx = base + 1 + k;
                if (c.type === "popup" && c.options && c.options.length) {
                    try { L.property("ADBE Effect Parade").property(idx).property(1).setPropertyParameters(c.options); }
                    catch (e2) { result.menuFailed = true; }
                }
                var dp = L.property("ADBE Effect Parade").property(idx).property(1);
                var s = (P.replace && c.src) ? pem_resolveSource(L, c.src) : null;
                if (s) {
                    var target = { fx: null, param: PEM_CONTROL_PARAM[c.type] };
                    pem_addRewrite(map, s.fx, s.prop, target);
                    targetsByK[k] = target;
                    var srcIdx = s.fx.propertyIndex;
                    result.keys += pem_copyProperty(s.prop, L.property("ADBE Effect Parade").property(idx).property(1));
                    if (!seenIdx[srcIdx]) { seenIdx[srcIdx] = true; removeIdx.push(srcIdx); }
                    result.moved++;
                } else {
                    pem_setControlDefault(dp, c, size);
                }
                result.added++;
            }
            result.applied++;
        }

        if (P.replace && removeIdx.length) {
            var layer = targets[0];
            var firstIdx = 0;
            for (i = 0; i < removeIdx.length; i++) if (!firstIdx || removeIdx[i] < firstIdx) firstIdx = removeIdx[i];
            result.removed = pem_removeDescending(layer.property("ADBE Effect Parade"), removeIdx);
            // The new controls are now the last n effects. Name them (originals with the same names are
            // gone, so no " 2" suffixes) and move them, in order, to where the first original was.
            for (k = 0; k < n; k++) {
                var par = layer.property("ADBE Effect Parade");
                var nfx = par.property(par.numProperties - n + 1 + k);
                try { if (nfx.name !== C[k].name) nfx.name = C[k].name; } catch (e3) {}
                var finalName = par.property(par.numProperties - n + 1 + k).name;
                if (targetsByK[k]) targetsByK[k].fx = finalName;
                try { par.property(par.numProperties - n + 1 + k).moveTo(firstIdx + k); } catch (e4) {}
            }
            result.expressions = pem_rewriteExpressions(comp, layer, map);
        }

        app.endUndoGroup();
        undoOpen = false;
        return JSON.stringify(result);
    } catch (err) {
        if (undoOpen) { try { app.endUndoGroup(); } catch (e) {} }
        return "ERROR: " + err.toString();
    }
}
