"""The Table: a radio studio seen from your own chair. Renders the room once per light, so a browser can add them up."""
import bpy, math, sys, os
from mathutils import Vector
args = sys.argv[sys.argv.index('--')+1:]
out, W, H, samples = args[0], int(args[1]), int(args[2]), int(args[3])
tall = len(args) > 4 and args[4] == 'tall'; only = None
bpy.ops.wm.read_factory_settings(use_empty=True)
S = bpy.context.scene

def mat(name, color, rough=0.5, metal=0.0, emit=0, bump=None, wood=False, coat=0):
    m = bpy.data.materials.new(name); m.use_nodes = True
    n = m.node_tree; b = next(x for x in n.nodes if x.type == 'BSDF_PRINCIPLED')
    b.inputs['Base Color'].default_value = (*color, 1); b.inputs['Roughness'].default_value = rough; b.inputs['Metallic'].default_value = metal
    if coat: b.inputs['Coat Weight'].default_value = coat; b.inputs['Coat Roughness'].default_value = 0.12
    b.inputs['Emission Color'].default_value = (*color, 1); b.inputs['Emission Strength'].default_value = emit
    if wood:
        co = n.nodes.new('ShaderNodeTexCoord'); mp = n.nodes.new('ShaderNodeMapping'); mp.inputs['Scale'].default_value = (1.2, 14, 1.2)
        no = n.nodes.new('ShaderNodeTexNoise'); no.inputs['Scale'].default_value = 2.2; no.inputs['Detail'].default_value = 9; no.inputs['Distortion'].default_value = 0.7
        ra = n.nodes.new('ShaderNodeValToRGB'); ra.color_ramp.elements[0].position = 0.32; ra.color_ramp.elements[1].position = 0.72
        ra.color_ramp.elements[0].color = (0.055, 0.022, 0.010, 1); ra.color_ramp.elements[1].color = (0.23, 0.105, 0.045, 1)
        n.links.new(co.outputs['Object'], mp.inputs[0]); n.links.new(mp.outputs[0], no.inputs['Vector']); n.links.new(no.outputs[0], ra.inputs[0]); n.links.new(ra.outputs[0], b.inputs['Base Color'])
    if bump:
        no = n.nodes.new('ShaderNodeTexNoise'); no.inputs['Scale'].default_value = bump[0]; no.inputs['Detail'].default_value = 6
        bu = n.nodes.new('ShaderNodeBump'); bu.inputs['Strength'].default_value = bump[1]
        n.links.new(no.outputs[0], bu.inputs['Height']); n.links.new(bu.outputs[0], b.inputs['Normal'])
    return m
WOOD = mat('walnut', (0.2,0.1,0.05), 0.34, wood=True, coat=0.5)
SLAT = mat('slat', (0.2,0.1,0.05), 0.5, wood=True)
FELT = mat('felt', (0.012,0.013,0.018), 0.95, bump=(300,0.3))
LEATHER = mat('leather', (0.075,0.028,0.016), 0.42, bump=(160,0.12))
BLACK = mat('black', (0.012,0.012,0.013), 0.38, 0.6)
BRASS = mat('brass', (0.72,0.45,0.17), 0.24, 1.0)
MESH = mat('mesh', (0.10,0.10,0.11), 0.35, 1.0, bump=(420,0.8))
RUG = mat('rug', (0.05,0.016,0.018), 1.0, bump=(200,0.6))

def finish(o, m, bevel=0, smooth=True):
    o.data.materials.append(m)
    if bevel:
        b = o.modifiers.new('b','BEVEL'); b.width = bevel; b.segments = 4
    if smooth:
        for p in o.data.polygons: p.use_smooth = True
        if bevel: o.modifiers.new('n','WEIGHTED_NORMAL')
    return o
def cyl(r, h, loc, m, rot=(0,0,0), bevel=0, v=96, r2=None):
    bpy.ops.mesh.primitive_cone_add(vertices=v, radius1=r, radius2=r if r2 is None else r2, depth=h, location=loc, rotation=rot); return finish(bpy.context.object, m, bevel)
def box(size, loc, m, rot=(0,0,0), bevel=0.01):
    bpy.ops.mesh.primitive_cube_add(size=1, location=loc, rotation=rot); o = bpy.context.object; o.scale = size
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True); return finish(o, m, bevel)
def rod(a, b, r, m):
    a, b = Vector(a), Vector(b); d = b-a
    return cyl(r, d.length, (a+b)/2, m, d.to_track_quat('Z','Y').to_euler(), v=24)

# room
box((14,14,0.1), (0,0,-0.05), mat('floor',(0.02,0.018,0.018),0.35), bevel=0)
cyl(2.7, 0.02, (0,0.2,0.01), RUG, v=128)
R = 4.3
for i in range(150):
    a = math.radians(-32 + i*244/149); box((0.055,0.09,3.6), (R*math.cos(a), R*math.sin(a)+0.2, 1.8), SLAT, (0,0,a+math.pi/2), 0.006)
bpy.ops.mesh.primitive_cylinder_add(vertices=128, radius=R+0.12, depth=3.8, location=(0,0.2,1.9), end_fill_type='NOTHING'); finish(bpy.context.object, FELT)
# table
before = set(S.objects)
cyl(1.45, 0.06, (0,0,0.73), WOOD, bevel=0.022, v=160); cyl(1.462, 0.014, (0,0,0.725), BRASS, v=160)
cyl(0.95, 0.004, (0,0,0.7615), FELT, v=128); cyl(0.96, 0.003, (0,0,0.7612), BRASS, v=128)
cyl(0.5, 0.7, (0,0,0.35), BLACK, r2=0.22)
# the centre glass: glows when on air
glass = mat('air', (1.0,0.09,0.045), 0.3, emit=0.0); cyl(0.20, 0.05, (0,0,0.785), BLACK, bevel=0.012); cyl(0.165, 0.03, (0,0,0.815), glass, bevel=0.012)

front = set(S.objects) - before
SEATS = [90, 57, 123, 24, 156, -8, 188]   # filled in this order: across from you first
def mic(a, own=False):
    had = set(S.objects)
    c, s = math.cos(a), math.sin(a)
    base = Vector((c*1.12, s*1.12, 0.76)); side = Vector((-s, c, 0))
    b = base + side*0.27
    cyl(0.055, 0.03, b+Vector((0,0,0.015)), BLACK, bevel=0.006)
    k = b+Vector((c*0.02, s*0.02, 0.24)); rod(b, k, 0.008, BLACK)
    head = Vector((c*1.21, s*1.21, 1.035)); rod(k, head+side*0.05, 0.007, BRASS)
    d = Vector((c, s, 0.12)).normalized(); e = d.to_track_quat('Z','Y').to_euler()
    cyl(0.031, 0.10, head-d*0.045, BLACK, e, 0.006, 48); cyl(0.033, 0.075, head+d*0.04, MESH, e, 0.016, 48); cyl(0.0345, 0.008, head+d*0.002, BRASS, e, v=48)
    front.update(set(S.objects) - had)
def chair(a):
    c, s = math.cos(a), math.sin(a); r = 1.86; rot = (0,0,a+math.pi/2)
    box((0.56,0.52,0.12), (c*r, s*r, 0.47), LEATHER, rot, 0.05)
    q = r+0.27
    box((0.56,0.11,0.64), (c*q, s*q, 0.86), LEATHER, (math.radians(9),0,a+math.pi/2) , 0.05)
    cyl(0.03, 0.42, (c*r, s*r, 0.22), BRASS); cyl(0.27, 0.02, (c*r, s*r, 0.03), BRASS, bevel=0.006)
def lamp(a, name):
    c, s = math.cos(a), math.sin(a); r = 1.62; z = 2.12
    bpy.ops.mesh.primitive_cone_add(vertices=64, radius1=0.17, radius2=0.05, depth=0.15, location=(c*r,s*r,z), end_fill_type='NOTHING'); shade = finish(bpy.context.object, BLACK)
    so = shade.modifiers.new('s','SOLIDIFY'); so.thickness = 0.006; cyl(0.05,0.02,(c*r,s*r,z+0.08),BLACK,v=48); rod((c*r,s*r,z+0.07), (c*r,s*r,3.9), 0.004, BLACK); bpy.ops.mesh.primitive_torus_add(major_radius=0.171, minor_radius=0.004, major_segments=64, location=(c*r,s*r,z-0.074)); finish(bpy.context.object, BRASS)
    L = bpy.data.lights.new(name,'SPOT'); L.energy = 120; L.color = (1.0,0.70,0.42); L.spot_size = math.radians(78); L.spot_blend = 0.75; L.shadow_soft_size = 0.05
    o = bpy.data.objects.new(name, L); o.location = (c*r,s*r,z-0.085); S.collection.objects.link(o)
    o.rotation_euler = (Vector((c*1.72,s*1.72,0.8))-o.location).to_track_quat('-Z','Y').to_euler()
    bpy.ops.mesh.primitive_uv_sphere_add(radius=0.035, location=(c*r,s*r,z-0.05)); bm = mat(name+'_bulb',(1.0,0.72,0.42),emit=0.0); finish(bpy.context.object, bm); bpy.context.object.visible_shadow = False
    return o, bm
groups = {}
for i, deg in enumerate(SEATS):
    a = math.radians(deg); chair(a); mic(a); o, bm = lamp(a, f'seat{i}'); groups[f'seat{i}'] = ([o],[(bm,22)])
mic(math.radians(-90)); o, bm = lamp(math.radians(-90), 'me'); groups['me'] = ([o],[(bm,22)])
def area(name, loc, target, size, power, color):
    L = bpy.data.lights.new(name,'AREA'); L.energy = power; L.color = color; L.size = size
    o = bpy.data.objects.new(name,L); o.location = loc; o.rotation_euler = (Vector(target)-Vector(loc)).to_track_quat('-Z','Y').to_euler(); S.collection.objects.link(o); return o
room = [area('fill',(0,-1.5,3.7),(0,0.5,0.7),3.2,60,(0.50,0.62,1.0))]
for i in range(9):
    a = math.radians(10+i*20); room.append(area(f'w{i}',(4.05*math.cos(a),4.05*math.sin(a)+0.2,0.08),(4.25*math.cos(a),4.25*math.sin(a)+0.2,2.6),0.35,5,(1.0,0.55,0.28)))
groups['room'] = (room,[])
P = bpy.data.lights.new('air','POINT'); P.energy = 13; P.color = (1,0.10,0.05); P.shadow_soft_size = 0.14
po = bpy.data.objects.new('air',P); po.location = (0,0,1.25); S.collection.objects.link(po)
rim = []
for i in range(7):
    a = math.radians(20+i*23.3); rim.append(area(f'r{i}',(4.0*math.cos(a),4.0*math.sin(a)+0.2,3.5),(4.25*math.cos(a),4.25*math.sin(a)+0.2,1),0.3,7,(1,0.08,0.05)))
groups['air'] = ([po]+rim,[(glass,1.3)])

cam = bpy.data.cameras.new('cam'); cam.lens = 24; cam.sensor_width = 36; co = bpy.data.objects.new('cam',cam); S.collection.objects.link(co); S.camera = co
co.location = (0,-2.55,1.72); co.rotation_euler = (Vector((0,0.55,0.93))-co.location).to_track_quat('-Z','Y').to_euler()
if tall:
    cam.sensor_fit = 'HORIZONTAL'; cam.lens = 29
    co.location = (0,-3.3,3.35); co.rotation_euler = (Vector((0,0.12,0.72))-co.location).to_track_quat('-Z','Y').to_euler()
    for o in S.objects:   # from above, the lamps would hide the people
        if o.type == 'MESH' and o.location.z > 1.95 and Vector(o.location.xy).length < 2.0: o.hide_render = True
S.world = bpy.data.worlds.new('w'); S.world.use_nodes = True
for x in S.world.node_tree.nodes:
    if x.type == 'BACKGROUND': x.inputs[1].default_value = 0
S.render.engine = 'CYCLES'; S.cycles.samples = samples; S.cycles.use_denoising = True; S.cycles.max_bounces = 8
pr = bpy.context.preferences.addons['cycles'].preferences; pr.compute_device_type = 'METAL'; pr.get_devices()
for d in pr.devices: d.use = True
S.cycles.device = 'GPU'; S.render.resolution_x, S.render.resolution_y, S.render.resolution_percentage = W, H, 100
S.view_settings.view_transform = 'Standard'; S.view_settings.look = 'None'; S.render.image_settings.file_format = 'PNG'; S.render.image_settings.color_depth = '16'; S.render.image_settings.color_mode = 'RGB'
from bpy_extras.object_utils import world_to_camera_view
import json; bpy.context.view_layer.update(); pts = {}
for i, deg in list(enumerate(SEATS))+[('me',-90)]:
    a = math.radians(deg); q = {}
    for k,(r,z) in dict(head=(1.95,1.32),table=(1.12,0.77)).items():
        v = world_to_camera_view(S, co, Vector((r*math.cos(a), r*math.sin(a), z))); q[k] = [round(v.x,4), round(1-v.y,4), round(v.z,3)]
    pts[str(i)] = dict(angle=deg, **q)
json.dump(pts, open(os.path.join(out,'seats.json'),'w'), indent=1)
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(out,'table.blend'))
if 'mask' in args:   # white: what stands between you and the people
    def flat(n,v):
        m = bpy.data.materials.new(n); m.use_nodes = True; t = m.node_tree; t.nodes.clear()
        e = t.nodes.new('ShaderNodeEmission'); e.inputs[0].default_value = (v,v,v,1); o = t.nodes.new('ShaderNodeOutputMaterial'); t.links.new(e.outputs[0], o.inputs[0]); return m
    w, k = flat('w',1), flat('k',0)
    for o in S.objects:
        if o.type == 'MESH':
            for sl in o.material_slots: sl.material = w if o in front else k
        elif o.type == 'LIGHT': o.hide_render = True
    S.cycles.samples = 32; S.cycles.use_denoising = False; S.render.filepath = os.path.join(out,'front.png'); bpy.ops.render.render(write_still=True); sys.exit()
for g in groups:
    if only and g not in only: continue
    for k,(ls,ms) in groups.items():
        for l in ls: l.hide_render = k != g
        for m,e in ms: next(x for x in m.node_tree.nodes if x.type=='BSDF_PRINCIPLED').inputs['Emission Strength'].default_value = e if k==g else 0
    S.render.filepath = os.path.join(out, g+'.png'); bpy.ops.render.render(write_still=True)
