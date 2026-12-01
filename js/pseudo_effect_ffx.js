// ── Pseudo Effect .ffx builder ────────────────────────────────────────────────
// Generates After Effects animation presets (.ffx) that carry their own pseudo-effect definition,
// so a custom effect (named sliders, angles, checkboxes, colors, points, dropdowns, layer pickers,
// collapsible groups) can be injected at runtime with Layer.applyPreset — no PresetEffects.xml
// edit, no admin rights, no AE restart. AE also stores the definition inside the .aep from then on.
//
// Pure Node/Buffer code with no CEP dependencies (the panel UI lives in pseudo_effect.js), so it
// can be exercised from plain `node` too. Format notes, reverse-engineered:
//   - RIFX (big-endian RIFF) container, form type 'FaFX', followed by a raw XMP packet.
//   - LIST sspc holds the effect: LIST parT = definition (parn count + [tdmn matchname, pard,
//     optional pdnm]*), LIST tdgp = current values ([tdmn, LIST tdbs]*, then AE's built-in tail).
//   - pard (148 bytes): [15] PF_ParamType, [16..47] name, [56..] the AE SDK's PF_ParamDefUnion
//     written big-endian (PF_FloatSliderDef, PF_AngleDef, PF_ColorDef, PF_PointDef, ...).
//   - Each param's matchname is '<effect matchname>-NNNN' (NNNN = 0-based position in parT).
// data/pseudo_effect/template.ffx is a generated effect holding one of every param kind; each new
// effect is assembled by cloning those chunks and patching names/values.
(function (root) {
    'use strict';

    var Buffer = (typeof require === 'function') ? require('buffer').Buffer : root.Buffer;

    var PF = { LAYER: 0, ANGLE: 3, CHECKBOX: 4, COLOR: 5, POINT: 6, POPUP: 7, NO_DATA: 9,
               FLOAT_SLIDER: 10, GROUP_START: 13, GROUP_END: 14, POINT_3D: 18 };

    var KIND_BY_PFTYPE = {};
    KIND_BY_PFTYPE[PF.ANGLE] = 'angle';       KIND_BY_PFTYPE[PF.CHECKBOX] = 'checkbox';
    KIND_BY_PFTYPE[PF.COLOR] = 'color';       KIND_BY_PFTYPE[PF.POINT] = 'point';
    KIND_BY_PFTYPE[PF.POPUP] = 'popup';       KIND_BY_PFTYPE[PF.FLOAT_SLIDER] = 'slider';
    KIND_BY_PFTYPE[PF.GROUP_START] = 'group'; KIND_BY_PFTYPE[PF.GROUP_END] = 'end';
    KIND_BY_PFTYPE[PF.POINT_3D] = 'point3d';  KIND_BY_PFTYPE[PF.NO_DATA] = 'builtin';

    var NAME_MAX = 31;        // pard name field is char[32]
    // AE's effect matchname limit (PF_MAX_EFFECT_MATCH_NAME_LEN): longer ones fail to register and
    // applyPreset errors with "asked to create unknown property". AE's own Dropdown Menu Control
    // pseudo effect sits exactly at 31. Param matchnames ('<effect>-NNNN') then fit the 40-byte tdmn.
    var MATCH_MAX = 31;

    // ── Chunk tree ────────────────────────────────────────────────────────────

    function parse(buf) {
        function walk(off, end) {
            var out = [];
            while (off + 8 <= end) {
                var id = buf.toString('latin1', off, off + 4);
                var size = buf.readUInt32BE(off + 4);
                var body = off + 8;
                if (id === 'LIST' || id === 'RIFX') {
                    out.push({ id: id, type: buf.toString('latin1', body, body + 4),
                               children: walk(body + 4, body + size) });
                } else {
                    out.push({ id: id, data: Buffer.from(buf.slice(body, body + size)) });
                }
                off = body + size + (size & 1);
            }
            return out;
        }
        var rifxEnd = 8 + buf.readUInt32BE(4);
        var tree = walk(0, rifxEnd)[0];
        rifxEnd += rifxEnd & 1;
        return { tree: tree, trailer: Buffer.from(buf.slice(rifxEnd)) };
    }

    function serialize(node) {
        var body;
        if (node.children) {
            body = Buffer.concat([Buffer.from(node.type, 'latin1')].concat(node.children.map(serialize)));
        } else {
            body = node.data;
        }
        var hdr = Buffer.alloc(8);
        hdr.write(node.id, 0, 4, 'latin1');
        hdr.writeUInt32BE(body.length, 4);
        var parts = [hdr, body];
        if (body.length & 1) parts.push(Buffer.alloc(1));
        return Buffer.concat(parts);
    }

    function clone(node) {
        if (node.children) return { id: node.id, type: node.type, children: node.children.map(clone) };
        return { id: node.id, data: Buffer.from(node.data) };
    }

    function findList(node, type) {
        for (var i = 0; i < node.children.length; i++) {
            var c = node.children[i];
            if (c.children && c.type === type) return c;
        }
        return null;
    }

    function findDeep(node, type) {
        for (var i = 0; i < node.children.length; i++) {
            var c = node.children[i];
            if (!c.children) continue;
            if (c.type === type) return c;
            var r = findDeep(c, type);
            if (r) return r;
        }
        return null;
    }

    // ── Field helpers ─────────────────────────────────────────────────────────

    function fixedStr(s, n) {                      // zero-padded C string of width n
        var b = Buffer.alloc(n);
        var src = Buffer.from(String(s), 'latin1');
        if (src.length >= n) throw new Error('"' + s + '" is too long (max ' + (n - 1) + ' characters).');
        src.copy(b, 0);
        return b;
    }

    function utf8Data(s) {                         // 'Utf8' + len + bytes, padded even INSIDE the size, as AE writes it
        var str = Buffer.from(String(s), 'utf8');
        var len = 8 + str.length;
        var b = Buffer.alloc(len + (len & 1));
        b.write('Utf8', 0, 4, 'latin1');
        b.writeUInt32BE(str.length, 4);
        str.copy(b, 8);
        return b;
    }

    function chunk(id, data) { return { id: id, data: data }; }
    function tdmn(name) { return chunk('tdmn', fixedStr(name, 40)); }
    function pad4(n) { return ('0000' + n).slice(-4); }
    function fixed1616(v) { return Math.round(v * 65536) | 0; }

    function rgb255(c) {
        if (typeof c === 'string') {
            var h = c.replace(/^#/, '');
            if (h.length === 3) h = h.charAt(0) + h.charAt(0) + h.charAt(1) + h.charAt(1) + h.charAt(2) + h.charAt(2);
            return [parseInt(h.substr(0, 2), 16) || 0, parseInt(h.substr(2, 2), 16) || 0, parseInt(h.substr(4, 2), 16) || 0];
        }
        return [0, 1, 2].map(function (i) { return Math.max(0, Math.min(255, Math.round(Number(c[i]) || 0))); });
    }

    function num(v, d) { v = Number(v); return isFinite(v) ? v : d; }
    function has(o, k) { return o[k] !== undefined && o[k] !== null && o[k] !== ''; }

    // ── Templates ─────────────────────────────────────────────────────────────

    function loadTemplates(buf) {
        var parsed = parse(buf);
        var sspc = findDeep(parsed.tree, 'sspc');
        var parT = findList(sspc, 'parT'), tdgp = findList(sspc, 'tdgp');
        var T = { tree: parsed.tree, trailer: parsed.trailer, pard: {}, tdbs: {}, tdgpTail: [] };

        var pards = parT.children.filter(function (c) { return c.id === 'pard'; });
        var tdbsList = tdgp.children.filter(function (c) { return c.children && c.type === 'tdbs'; });
        pards.forEach(function (p, i) {
            var t = p.data[15];
            var kind = KIND_BY_PFTYPE[t];
            if (t === PF.LAYER) kind = (i === 0) ? 'input' : 'layer';
            if (!kind || T.pard[kind]) return;
            T.pard[kind] = p;
            if (kind !== 'builtin') T.tdbs[kind] = tdbsList[i];
        });
        var lastIdx = tdgp.children.indexOf(tdbsList[pards.length - 2]);
        T.tdgpTail = tdgp.children.slice(lastIdx + 1);

        ['input', 'group', 'end', 'builtin', 'slider', 'angle', 'checkbox', 'color', 'point', 'point3d', 'popup', 'layer']
            .forEach(function (k) { if (!T.pard[k]) throw new Error('Pseudo effect template is missing a "' + k + '" parameter.'); });
        return T;
    }

    // ── Spec → flat param list ────────────────────────────────────────────────
    // spec.params is a tree: { type:'group', name, children:[...] } nests. Group ends are implicit.

    function flatten(params) {
        var out = [];
        (params || []).forEach(function (p) {
            if (p.type === 'group') {
                out.push(p);
                out = out.concat(flatten(p.children));
                out.push({ type: 'end' });
            } else {
                out.push(p);
            }
        });
        return out;
    }

    function makePard(T, p) {
        var d = Buffer.from(T.pard[p.type].data);
        fixedStr(p.name || '', 32).copy(d, 16);
        var dv, v;
        switch (p.type) {
            case 'slider':                                     // PF_FloatSliderDef
                dv = num(p.default, 0);
                d.writeDoubleBE(num(p.value, dv), 56);
                d.writeFloatBE(num(p.valid_min, -1000000), 104);
                d.writeFloatBE(num(p.valid_max, 1000000), 108);
                d.writeFloatBE(num(p.slider_min, 0), 112);
                d.writeFloatBE(num(p.slider_max, 100), 116);
                d.writeFloatBE(dv, 120);
                d.writeInt16BE(num(p.precision, 1) | 0, 124);
                d.writeInt16BE(p.percent ? 1 : 0, 126);
                break;
            case 'angle':                                      // PF_AngleDef (16.16 fixed)
                dv = num(p.default, 0);
                d.writeInt32BE(fixed1616(num(p.value, dv)), 56);
                d.writeInt32BE(fixed1616(dv), 60);
                break;
            case 'checkbox':                                   // PF_CheckBoxDef
                dv = p.default ? 1 : 0;
                d.writeInt32BE(has(p, 'value') ? (p.value ? 1 : 0) : dv, 56);
                d.writeInt32BE(dv, 60);
                break;
            case 'color':                                      // PF_ColorDef: value ARGB, default ARGB
                dv = rgb255(has(p, 'default') ? p.default : [255, 255, 255]);
                v = has(p, 'value') ? rgb255(p.value) : dv;
                Buffer.from([255, v[0], v[1], v[2], 255, dv[0], dv[1], dv[2]]).copy(d, 56);
                break;
            case 'point':                                      // PF_PointDef: value = fraction, default = percent
                dv = p.default || [50, 50];
                v = p.value || dv;
                d.writeInt32BE(fixed1616(num(v[0], 50) / 100), 56);
                d.writeInt32BE(fixed1616(num(v[1], 50) / 100), 60);
                d.writeInt32BE(0, 64);
                d.writeInt32BE(fixed1616(num(dv[0], 50)), 68);
                d.writeInt32BE(fixed1616(num(dv[1], 50)), 72);
                break;
            case 'point3d':                                    // PF_Point3DDef: 3 doubles fraction, 3 doubles percent
                dv = p.default || [50, 50, 0];
                v = p.value || dv;
                for (var i = 0; i < 3; i++) {
                    d.writeDoubleBE(num(v[i], 0) / 100, 56 + i * 8);
                    d.writeDoubleBE(num(dv[i], 0), 80 + i * 8);
                }
                break;
            case 'popup':                                      // PF_PopupDef: value i32, count i16, default i16
                dv = num(p.default, 1) | 0;
                d.writeInt32BE(num(p.value, dv) | 0, 56);
                d.writeInt16BE(p.options.length, 60);
                d.writeInt16BE(dv, 62);
                break;
        }
        return chunk('pard', d);
    }

    function makeTdbs(T, p, effectName) {
        var t = clone(T.tdbs[p.type]);
        var hasRange = false;
        t.children.forEach(function (c) {
            if (c.id === 'tdsn') c.data = utf8Data(p.type === 'end' ? effectName : (p.name || ''));
            if (c.id === 'cdat') {
                var d = c.data, v;
                switch (p.type) {
                    case 'slider': case 'angle': case 'popup':
                        d.writeDoubleBE(num(has(p, 'value') ? p.value : p.default, p.type === 'popup' ? 1 : 0), 0); break;
                    case 'checkbox':
                        d.writeDoubleBE((has(p, 'value') ? p.value : p.default) ? 1 : 0, 0); break;
                    case 'color':
                        v = rgb255(has(p, 'value') ? p.value : (has(p, 'default') ? p.default : [255, 255, 255]));
                        d.writeDoubleBE(255, 0);
                        for (var i = 0; i < 3; i++) d.writeDoubleBE(v[i], 8 + i * 8);
                        break;
                    case 'point':
                        v = p.value || p.default || [50, 50];
                        d.writeDoubleBE(num(v[0], 50) / 100, 0); d.writeDoubleBE(num(v[1], 50) / 100, 8); break;
                    case 'point3d':
                        v = p.value || p.default || [50, 50, 0];
                        for (var j = 0; j < 3; j++) d.writeDoubleBE(num(v[j], 0) / 100, j * 8);
                        break;
                }
            }
            if (p.type === 'slider' && (c.id === 'tdum' || c.id === 'tduM')) {
                hasRange = true;
                c.data = Buffer.alloc(8);
                c.data.writeDoubleBE(c.id === 'tdum' ? num(p.slider_min, 0) : num(p.slider_max, 100), 0);
            }
            if (p.type === 'layer' && c.id === 'tdpi') c.data = Buffer.alloc(4);  // no layer chosen
        });
        if (p.type === 'slider' && !hasRange) {
            var lo = Buffer.alloc(8), hi = Buffer.alloc(8);
            lo.writeDoubleBE(num(p.slider_min, 0), 0); hi.writeDoubleBE(num(p.slider_max, 100), 0);
            t.children.push(chunk('tdum', lo), chunk('tduM', hi));
        }
        return t;
    }

    // ── Validation ────────────────────────────────────────────────────────────

    var KINDS = ['group', 'slider', 'angle', 'checkbox', 'color', 'point', 'point3d', 'popup', 'layer'];

    function validate(spec) {
        var errs = [];
        if (!spec.name || !String(spec.name).trim()) errs.push('Give the effect a name.');
        else if (String(spec.name).length > NAME_MAX) errs.push('Effect name is longer than ' + NAME_MAX + ' characters.');
        if (!/^Pseudo\/[\x20-\x7e]+$/.test(spec.matchname || '') || spec.matchname.length > MATCH_MAX)
            errs.push('Internal match name is invalid.');
        var flat = flatten(spec.params);
        var real = flat.filter(function (p) { return p.type !== 'end'; });
        if (!real.length) errs.push('Add at least one control.');
        var seen = {};
        real.forEach(function (p) {
            var label = '"' + (p.name || '(unnamed)') + '"';
            if (KINDS.indexOf(p.type) < 0) { errs.push('Unknown control type ' + p.type + '.'); return; }
            if (!p.name || !String(p.name).trim()) errs.push('Every control needs a name.');
            else if (/[^\x20-\x7e\xa0-\xff]/.test(p.name)) errs.push(label + ' uses characters AE can\'t store in a control name.');
            else if (p.name.length > NAME_MAX) errs.push(label + ' is longer than ' + NAME_MAX + ' characters.');
            if (p.type !== 'group' && p.name) {
                var key = p.name.toLowerCase();
                if (seen[key]) errs.push('Two controls are named ' + label + ' — expressions couldn\'t tell them apart.');
                seen[key] = true;
            }
            if (p.type === 'slider') {
                var vmin = num(p.valid_min, -1000000), vmax = num(p.valid_max, 1000000);
                var smin = num(p.slider_min, 0), smax = num(p.slider_max, 100), dv = num(p.default, 0);
                if (!(vmin < vmax)) errs.push(label + ': Min must be less than Max.');
                if (!(smin < smax)) errs.push(label + ': Slider Min must be less than Slider Max.');
                if (smin < vmin || smax > vmax) errs.push(label + ': the slider range must sit inside Min–Max.');
                if (dv < vmin || dv > vmax) errs.push(label + ': Default must sit inside Min–Max.');
            }
            if (p.type === 'popup') {
                if (!p.options || p.options.length < 1) errs.push(label + ' needs at least one item.');
                else {
                    if (p.options.some(function (o) { return o.indexOf('|') >= 0; })) errs.push(label + ': items can\'t contain "|".');
                    var d = num(p.default, 1);
                    if (d < 1 || d > p.options.length) errs.push(label + ': default item is out of range.');
                }
            }
        });
        return errs;
    }

    // ── Build ─────────────────────────────────────────────────────────────────
    // Returns { buffer, matchname, paramMatchnames: [{ uid, matchname }] } — the matchnames let the
    // host find each new control on the applied effect (effect.property('<match>-NNNN')).

    function build(spec, T) {
        var errs = validate(spec);
        if (errs.length) throw new Error(errs[0]);
        var name = String(spec.name), match = spec.matchname;
        var flat = [{ type: 'input' }].concat(flatten(spec.params));

        var tree = clone(T.tree);
        var sspc = findDeep(tree, 'sspc');
        var besc = findList(tree, 'besc');

        // Effect identity: the tdsp path that names the effect, and its display name.
        besc.children.forEach(function (c) {
            if (c.children && c.type === 'tdsp') {
                c.children.forEach(function (si) {
                    if (!si.children) return;
                    si.children.forEach(function (x) {
                        if (x.id === 'tdmn' && x.data.toString('latin1', 0, 7) === 'Pseudo/') x.data = fixedStr(match, 40);
                    });
                });
            }
            if (c.id === 'tdsn') c.data = utf8Data(name);
        });

        // Definition.
        var parT = findList(sspc, 'parT');
        var parn = Buffer.alloc(4); parn.writeUInt32BE(flat.length + 1, 0);
        var defs = [chunk('parn', parn)];
        var paramMatchnames = [];
        flat.forEach(function (p, i) {
            var mn = match + '-' + pad4(i);
            defs.push(tdmn(mn), makePard(T, p));
            if (p.type === 'checkbox') defs.push(chunk('pdnm', utf8Data(p.label || '')));
            if (p.type === 'popup') defs.push(chunk('pdnm', utf8Data(p.options.join('|'))));
            if (p.uid !== undefined) paramMatchnames.push({ uid: p.uid, matchname: mn });
        });
        defs.push(tdmn('ADBE Effect Built In Params'), clone(T.pard.builtin));
        parT.children = defs;

        // Values.
        var tdgp = findList(sspc, 'tdgp');
        var vals = tdgp.children.slice(0, 2).map(clone);       // tdsb + tdsn (effect name)
        vals.forEach(function (c) { if (c.id === 'tdsn') c.data = utf8Data(name); });
        flat.forEach(function (p, i) { vals.push(tdmn(match + '-' + pad4(i)), makeTdbs(T, p, name)); });
        tdgp.children = vals.concat(T.tdgpTail.map(clone));

        return {
            buffer: Buffer.concat([serialize(tree), T.trailer]),
            matchname: match,
            paramMatchnames: paramMatchnames
        };
    }

    // Deterministic matchname: 'Pseudo/LU_<slug>_<hash>'. The hash covers the whole definition, so any
    // change (names, ranges, defaults, order) yields a new matchname — AE caches pseudo-effect
    // definitions per matchname, and reusing one for a changed layout would leave the stale one in use.
    // 'Pseudo/LU_' (10) + slug (≤14) + '_' + 6 hex = at most 31 characters (MATCH_MAX).
    function makeMatchname(spec) {
        var slug = String(spec.name || 'Effect').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 14).replace(/_+$/, '') || 'Effect';
        var def = JSON.stringify([spec.name, stripRuntime(spec.params)]);
        var h = 0x811c9dc5;
        for (var i = 0; i < def.length; i++) { h ^= def.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
        return 'Pseudo/LU_' + slug + '_' + ('00000000' + h.toString(16)).slice(-8).slice(0, 6);
    }

    function stripRuntime(params) {             // drop UI-only fields so they don't perturb the hash
        return (params || []).map(function (p) {
            var o = {};
            Object.keys(p).sort().forEach(function (k) {
                if (k === 'uid' || k === 'src' || k === 'value' || k === 'collapsed') return;
                o[k] = (k === 'children') ? stripRuntime(p[k]) : p[k];
            });
            return o;
        });
    }

    var api = { parse: parse, serialize: serialize, loadTemplates: loadTemplates, build: build,
                validate: validate, flatten: flatten, makeMatchname: makeMatchname,
                NAME_MAX: NAME_MAX, KINDS: KINDS };
    // CEP's mixed context defines both window and module, so set both rather than either/or.
    if (typeof window !== 'undefined') window.PseudoFFX = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(this);
