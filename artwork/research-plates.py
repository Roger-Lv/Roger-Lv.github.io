"""Original kinetic studies for the four research entrances. Blender 5 / Cycles.
blender -b --factory-startup -P artwork/research-plates.py -- gpu /tmp/plates
Pass a frame number as a third argument to proof just that frame.
Use --blend as the third argument to save an editable, keyframed scene.
"""
from math import cos, sin, pi, radians, exp
from pathlib import Path
import sys
import bpy
from mathutils import Vector

kind, output, *proof = sys.argv[sys.argv.index('--') + 1:]
folder = Path(output).resolve() / kind
folder.mkdir(parents=True, exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = 'CYCLES'
scene.render.resolution_x, scene.render.resolution_y = 640, 352
scene.render.resolution_percentage = 100
scene.render.fps = 24
scene.render.use_persistent_data = True
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGB'
scene.render.image_settings.compression = 10
prefs = bpy.context.preferences.addons['cycles'].preferences
if sys.platform == 'darwin':
    prefs.compute_device_type = 'METAL'
    prefs.get_devices()
    for dev in prefs.devices:
        dev.use = dev.type == 'METAL'
    if any(dev.use for dev in prefs.devices):
        scene.cycles.device = 'GPU'
scene.cycles.samples = 20
scene.cycles.max_bounces = 4
scene.cycles.diffuse_bounces = 2
scene.cycles.glossy_bounces = 3
scene.cycles.use_denoising = True
scene.cycles.use_adaptive_sampling = True
scene.cycles.adaptive_threshold = .055
scene.cycles.sample_clamp_indirect = 4
scene.view_settings.view_transform = 'AgX'
scene.view_settings.look = 'AgX - Medium High Contrast'
scene.world = bpy.data.worlds.new('Skylight')
scene.world.color = (.32, .36, .42)
frames = 96
animate = []


def material(name, rgb, metal=0, rough=.44, grain=0, glow=0):
    mat = bpy.data.materials.new(name)
    if bpy.app.version < (5, 0, 0):
        mat.use_nodes = True
    mat.diffuse_color = (*rgb, 1)
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    shader = nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = (*rgb, 1)
    shader.inputs["Roughness"].default_value = rough
    shader.inputs["Metallic"].default_value = metal
    if grain:
        noise = nodes.new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = grain
        noise.inputs["Detail"].default_value = 2
        bump = nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = .22
        bump.inputs["Distance"].default_value = .005
        coord = nodes.new("ShaderNodeTexCoord")
        links.new(coord.outputs["Object"], noise.inputs["Vector"])
        links.new(noise.outputs["Fac"], bump.inputs["Height"])
        links.new(bump.outputs["Normal"], shader.inputs["Normal"])
    if glow:
        shader.inputs["Emission Color"].default_value = (*rgb, 1)
        shader.inputs["Emission Strength"].default_value = glow
    return mat


paper = material('Limestone', (.65, .604, .518), rough=.87, grain=86)
milk = material('Porcelain', (.79, .746, .638), .14, .36, 68)
ink = material('Gunmetal', (.043, .054, .061), .77, .35, 82)
black = material('Carbon', (.012, .016, .019), .22, .44)
steel = material('Nickel', (.37, .41, .416), .83, .31, 100)
gold = material('Brass', (.69, .374, .128), .84, .265, 105)
teal = material('Petrol', (.018, .158, .174), .57, .28, 85)
marine = material('Oxide', (.048, .266, .294), .38, .27)
copper = material('Copper', (.55, .175, .041), .74, .31)
signal = material('Signal', (1, .387, .066), .45, .28, glow=2.8)
graphite = material('Fine rule', (.24, .236, .206), .23, .55)


def group(pos=(0, 0, 0)):
    obj = bpy.data.objects.new('Assembly', None)
    scene.collection.objects.link(obj)
    obj.location = pos
    return obj


def finish(obj, pos, mat, parent=None, bevel=0):
    obj.parent = parent
    obj.location = pos
    obj.data.materials.append(mat)
    if bevel:
        edge = obj.modifiers.new('Machined edge', 'BEVEL')
        edge.width = bevel
        edge.segments = 3
        edge.harden_normals = True
        obj.modifiers.new('Normals', 'WEIGHTED_NORMAL')
    return obj


def box(pos, size, mat, bevel=.008, parent=None):
    x, y, z = (v*.5 for v in size)
    mesh = bpy.data.meshes.new('Plate')
    mesh.from_pydata([(a*x, b*y, c*z) for c in (-1, 1) for a, b in
                      [(-1,-1), (1,-1), (1,1), (-1,1)]], [],
                     [(3,2,1,0), (4,5,6,7), (0,1,5,4), (1,2,6,5), (2,3,7,6), (3,0,4,7)])
    obj = bpy.data.objects.new('Plate', mesh)
    scene.collection.objects.link(obj)
    return finish(obj, pos, mat, parent, bevel)


def drum(pos, r, h, mat, parent=None):
    bpy.ops.mesh.primitive_cylinder_add(vertices=48, radius=r, depth=h)
    return finish(bpy.context.object, pos, mat, parent, min(r*.09, h*.18, .014))


def ball(pos, r, mat, parent=None):
    bpy.ops.mesh.primitive_uv_sphere_add(segments=40, ring_count=24, radius=r)
    shape = bpy.context.object
    for p in shape.data.polygons:
        p.use_smooth = True
    return finish(shape, pos, mat, parent)


def wire(points, radius, mat, parent=None):
    data = bpy.data.curves.new('Filament', 'CURVE')
    data.dimensions = '3D'
    data.resolution_u = 1
    data.bevel_depth = radius
    data.bevel_resolution = 3
    data.use_fill_caps = True
    spline = data.splines.new('POLY')
    spline.points.add(len(points)-1)
    for p, v in zip(spline.points, points):
        p.co = (*v, 1)
    obj = bpy.data.objects.new('Filament', data)
    scene.collection.objects.link(obj)
    return finish(obj, (0,0,0), mat, parent)


def circle(x, y, z, r, weight, mat, parent=None):
    return wire([(x+r*cos(i*pi/72),y+r*sin(i*pi/72),z) for i in range(145)], weight, mat, parent)


def face(obj, target):
    obj.rotation_euler = (Vector(target) - obj.location).to_track_quat('-Z','Y').to_euler()


def light(pos, power, width, tint):
    lamp = bpy.data.lights.new('Softbox', 'AREA')
    lamp.energy, lamp.size, lamp.color = power, width, tint
    obj = bpy.data.objects.new('Softbox', lamp)
    scene.collection.objects.link(obj)
    obj.location = pos
    face(obj, (0,0,0))


def studio(angle, elevation, height, span):
    cam = bpy.data.cameras.new('Orthographic')
    cam.type = 'ORTHO'
    cam.ortho_scale = span
    eye = bpy.data.objects.new('Camera', cam)
    scene.collection.objects.link(eye)
    scene.camera = eye

    def move(t):
        a, e = radians(angle + 2.6 * sin(2*pi*t)), radians(elevation)
        eye.location = (10*sin(a)*cos(e), -10*cos(a)*cos(e), 10*sin(e)+height)
        face(eye, (0, 0, height))
    animate.append(move)
    light((-4, -4.5, 7), 780, 3.8, (1, .908, .793))
    light((3, 2.5, 5.5), 530, 3.2, (.82, .92, 1))
    light((-3, 4, 2.5), 185, 2.2, (1, .85, .63))
    box((0,0,-.05), (32,32,.1), paper, 0)
    # A common engraved survey dial ground plane, with no screen-space overlays.
    for radius in (2.68, 2.74):
        circle(0,0,.002,radius,.004,graphite)
    for i in range(72):
        a = i*pi/36
        r = 2.79 + (.08 if i%6 == 0 else 0)
        wire([(d*cos(a), d*sin(a), .003) for d in (2.74,r)], .006, graphite)


def ease(a, b, t):
    u = max(0, min(1, (t-a)/(b-a)))
    return u*u*(3-2*u)


def pulse(t, a, b, c, d):
    return ease(a,b,t) - ease(c,d,t)


def gpu():
    studio(36, 35, .31, 7.38)
    for z, w, h, mat in [(.105,3.82,.16,ink),(.211,3.97,.07,gold),
                         (.285,4.06,.105,black),(.353,4,.056,ink)]:
        box((0,0,z),(w,w,h),mat,.025)
    for side in (-1, 1):
        for n in range(44):
            a = (n-21.5)*.084
            box((a,side*1.936,.385),(.047,.088,.014),gold,0)
            box((side*1.936,a,.385),(.088,.047,.014),gold,0)
    # Each bundle follows one of the four physical buses connecting neighbouring dies.
    for j in range(4):
        lane = group()
        lane.rotation_euler.z = j*pi/2
        for k in range(-5,6):
            y = -.97+k*.067
            box((0,y,.39),(.72,.029,.015),gold if k%2 else steel,0,lane)
            charge = box((0,y,.407),(.16,.038,.016),signal,0,lane)
            def transfer(t, obj=charge, start=.24+j*.115+abs(k)*.007):
                s = ease(start,start+.16,t)
                obj.location.x = (s-.5)*.7
                obj.scale.x = max(.001, sin(pi*s))
                obj.hide_render = s in (0, 1)
            animate.append(transfer)
    for j, (x,y) in enumerate([(-1,-1),(1,-1),(1,1),(-1,1)]):
        box((x,y,.415),(1.67,1.67,.065),steel,.032)
        box((x,y,.472),(1.56,1.56,.065),black,.022)
        for k in range(10):
            for side in [-1,1]:
                box((x+(k-4.5)*.133,y+side*.711,.554),(.065,.044,.21),gold,.006)
        die = group((x,y,.515))
        box((0,0,0),(1.54,1.54,.105),teal,.022,die)
        box((0,0,.068),(1.4,1.4,.045),gold,.02,die)
        box((0,0,.109),(1.34,1.34,.055),black,.015,die)
        core = (marine if j%2 else steel).copy()
        for u in range(4):
            for v in range(4):
                box(((u-1.5)*.306,(v-1.5)*.306,.146),(.285,.285,.034),
                    core if (u+v)%3 else teal,.01,die)
        for u in (-.31,.31):
            for v in (-.31,.31):
                box((u,v,.169),(.55,.018,.012),gold,0,die)
        live = box((0,0,.18),(.055,1.28,.018),signal,0,die)
        paint = core.node_tree.nodes["Principled BSDF"].inputs["Base Color"]
        def allocate(t, obj=die, bus=live, index=j, color=paint, idle=tuple(paint.default_value)):
            activity = pulse(t,.02+index*.06,.19+index*.06,.73+index*.04,.87+index*.04)
            color.default_value = [a + activity*(b-a) for a,b in zip(idle,(.8,.328,.064,1))]
            obj.location.z = .536 + .187*activity
            bus.scale.y = max(.001,activity)
            bus.hide_render = activity < .01
        animate.append(allocate)

def cloud():
    studio(32, 23, 1.13, 7.82)
    # A suspended scheduler and three physical slots. A third replica is
    # requested, then one of the two original replicas fails and is rebuilt.
    box((0,0,.085),(4.16,2.74,.12),ink,.044)
    box((0,0,.17),(4.21,2.79,.049),gold,.019)
    box((0,0,.24),(4.23,2.81,.106),milk,.036)
    for side in (-1,1):
        for x in (-1.91,1.91):
            drum((x,side*1.21,.3),.078,.02,ink)
            drum((x,side*1.21,.32),.045,.052,gold)
    for y in (-.94,.94):
        for h,depth,mat in [(2.15,.09,ink),(2.217,.044,gold),(2.272,.071,teal)]:
            box((0,y,h),(3.96,.16,depth),mat,.017)
    for x in (-1.91,-.635,.635,1.91):
        box((x,0,2.228),(.13,1.84,.17),ink,.025)
        for y in (-.94,.94):
            drum((x,y,2.32),.056,.042,gold)
    for k,x in enumerate([-1.27,0,1.27]):
        box((x,0,.32),(1.17,1.77,.12),black,.035)
        for v in range(9):
            box((x,(v-4)*.173,.39),(.95,.046,.027),steel,.009)
        cap = group((x,0,2.24))
        box((0,0,0),(1.02,1.58,.114),teal,.033,cap)
        box((0,0,.07),(.81,1.37,.026),marine,.015,cap)
        for y in (-.36,0,.36):
            box((0,y,.1),(.54,.15,.034),gold,.008,cap)
        unit = group((x,0,.395))
        for i in range(3):
            z = i*.39+.19
            box((0,0,z),(1.09,1.68,.36),milk if i!=1 else steel,.043,unit)
            box((0,-.84,z),(.99,.04,.29),ink,.017,unit)
            box((0,-.868,z),(.79,.036,.19),teal,.012,unit)
            for u in range(8):
                box(((u-4)*.079,-.894,z),(.036,.017,.144),black,0,unit)
            box((.339,-.896,z),(.066,.02,.062),gold,.009,unit)
            for u in range(12):
                box((.546,(u-5.5)*.113,z),(.018,.041,.256),ink,.008,unit)
        box((0,0,1.185),(1.085,1.675,.035),gold,.016,unit)
        box((0,0,1.216),(.99,1.56,.033),ink,.02,unit)
        for y in (-.49,.49):
            for v in range(2):
                circle(0,y,1.24,.17+.061*v,.014,steel,unit)
        def reconcile(t, rack=unit, head=cap, index=k):
            demand = 1 if index!=2 else pulse(t,.01,.12,.8,.92)
            present = [1,1-pulse(t,.34,.435,.55,.715),pulse(t,.12,.31,.865,.99)][index]
            head.scale = (max(.0001,demand), max(.0001,demand), max(.0001,demand))
            head.location.z = 2.24 + .14*(1-present)
            head.hide_render = demand < .01
            rack.hide_render = present < .01
            rack.scale.z = .90 + .10*present
            rack.location.z = .395 - (1-present)*1.57
        animate.append(reconcile)

def agents():
    studio(12, 16, 1.55, 7.5)
    # A miniature mechanical tree. The paths grow in dependency order,
    # split at the joints, then fold back towards the root during collection.
    for r,z,h,mat in [(1.44,.105,.16,ink),(1.39,.194,.034,gold),
                      (1.34,.25,.06,teal),(1.17,.3,.06,black),
                      (.88,.34,.055,steel),(.64,.42,.17,gold),(.52,.52,.13,ink)]:
        drum((0,0,z),r,h,mat)
    for i in range(32):
        a = pi*i/16
        box((1.245*cos(a),1.245*sin(a),.301),(.092,.023,.036),gold,0).rotation_euler.z = a
    root = (0,0,.75)
    ball(root,.33,teal)
    circle(0,0,.76,.326,.031,gold)

    def branch(a, b, level, delay, mat, radius):
        joint = group(b)
        ball((0,0,0),radius,mat,joint)
        circle(0,0,0,radius,.019,gold,joint)
        drum((0,0,radius*.91),radius*.36,.042,gold,joint)
        strands = []
        for n in range(7 if level==1 else 4):
            path = []
            for k in range(49):
                s = k/48
                bend = s*s*(3-2*s)
                rad = (.07 if level==1 else .046)*sin(pi*s)
                phi = 2*pi*(n/(7 if level==1 else 4)+s*.55)
                x = a[0]+(b[0]-a[0])*bend+rad*cos(phi)
                y = a[1]+(b[1]-a[1])*bend+rad*sin(phi)
                z = a[2]+(b[2]-a[2])*s
                path.append((x,y,z))
            strands.append(wire(path,.023 if level==1 else .015,[gold,teal,ink,steel][n%4]))
        def grow(t):
            # Phase shifted so the poster and loop boundary both show the full tree.
            v = (t+.63)%1
            if level == 1:
                f = .44+.56*pulse(v,.015+delay,.19+delay,.873+delay*.22,.995)
            else:
                f = pulse(v,.015+delay,.19+delay,.72+(.37-delay)*.34,.86)
            for strand in strands:
                strand.data.bevel_factor_end = f
                strand.hide_render = f < .005
            # Carry the terminal with the growing cable, including on retraction.
            u = f*f*(3-2*f)
            joint.location = (a[0]+(b[0]-a[0])*u, a[1]+(b[1]-a[1])*u, a[2]+(b[2]-a[2])*f)
            factor = .65+.35*f if level==1 else max(.001,ease(.01,.77,f))
            joint.scale = (factor,)*3
            joint.rotation_euler.y = (1-factor)*1.25
        animate.append(grow)
        if level == 2:
            # Completed work returns along an independent bow to the common hub.
            path = []
            for i in range(65):
                u = i/64
                x = b[0]*(1-u*u) + .24*sin(u*pi)*(1 if b[0]>0 else -1)
                y = b[1]*(1-u) - .92*sin(pi*u)
                z = b[2] - (b[2]-.75)*sin(pi*u*.5)
                path.append((x,y,z))
            arc = wire(path,.010,gold if mat==marine else teal)
            def collect(t):
                v = (t+.63)%1
                arc.data.bevel_factor_end = ease(.195+delay,.54+delay*.21,v)
                arc.data.bevel_factor_start = ease(.635+(.4-delay)*.15,.78,v)
                arc.hide_render = v<=.195+delay or v>=.78
            animate.append(collect)

    for i,(x,y,z) in enumerate([(-1.62,-.05,1.67),(-.53,.34,2.04),(.55,-.32,2.05),(1.62,.14,1.63)]):
        branch(root,(x,y,z),1,i*.031,teal if i%2 else ink,.236)
        for k in range(3):
            u = x*1.29+(k-1)*.49
            v = y + (.42 if k==1 else -.28)
            w = z + (1.04 if k==1 else .76) - abs(u)*.07
            branch((x,y,z),(u,v,w),2,.2+i*.031+.034*k,[marine,gold,teal][(k+i)%3],.155 if k==1 else .133)


def tokens():
    studio(-15, 19, 1.4, 7.6)
    # Six value vectors in an engraved rail feed the output at the right.
    # Softmax weights change both the physical filament widths and the sum.
    box((0,0,.12),(5.68,1.57,.16),ink,.055)
    box((0,0,.227),(5.57,1.5,.055),gold,.019)
    box((0,0,.296),(5.54,1.45,.102),black,.036)
    for y in (-.645,.645):
        for n in range(55):
            box((.098*(n-27),y,.353),(.018,.123 if n%5==2 else .063,.019),steel,0)
    values = [[.46+.36*sin((i+1)*1.54+k*1.18) for k in range(5)] for i in range(6)]
    wires, bars = [], []
    for i in range(7):
        x = (i-3)*.775
        box((x,0,.437),(.697,1.086,.18),gold if i==6 else steel,.036)
        box((x,0,.553),(.654,1.04,.091),ink,.018)
        row = []
        for k in range(5):
            val = values[i][k] if i<6 else .5
            bar = box((x,(k-2)*.192,.585+val*.38),(.58,.167,val*.76),gold if i==6 else [teal,marine,milk][(i+k)%3],.018)
            row.append(bar)
        bars.append(row)
        if i==6:
            continue
        bundle = []
        for k in range(5):
            points = []
            for n in range(73):
                s = n/72
                theta = pi*s
                x0 = x+(2.325-x)*(.5-.5*cos(theta))
                y0 = (k-2)*.192 + (.1*(i-2.5)+.08*(k-2))*sin(theta)
                z0 = .585  # mix() sets both moving end points and the vault height
                points.append((x0,y0,z0))
            bundle.append(wire(points,.015,[ink,gold,teal,teal,ink][k]))
        wires.append(bundle)

    def mix(t):
        logits = [1.85*cos(i*1.5-2*pi*t) + .6*cos(i+.9) for i in range(6)]
        weights = [exp(x)/sum(exp(s) for s in logits) for x in logits]
        for i, bundle in enumerate(wires):
            for strand in bundle:
                strand.data.bevel_depth = .006+.043*weights[i]
            for k, bar in enumerate(bars[i]):
                h = values[i][k]*.76+.47*weights[i]
                bar.scale.z = h/(values[i][k]*.76)
                bar.location.z = .585+h*.5
        for k, bar in enumerate(bars[-1]):
            h = sum(weight*values[i][k] for i,weight in enumerate(weights))*1.4
            bar.scale.z = h/.38
            bar.location.z = .585+h*.5
            for i, bundle in enumerate(wires):
                base = 2*bars[i][k].location.z-.585
                target = .585+h
                for n,p in enumerate(bundle[k].data.splines[0].points):
                    u = n/72
                    arch = sin(pi*u)
                    deck = (1-u)*base + u*target
                    p.co.z = deck + (1.46 + (6-i)*.229 + .05*k - deck)*arch
    animate.append(mix)


def save_editable():
    """Bake just the moving channels, with no external driver scripts."""
    scene.frame_start, scene.frame_end = 1, frames
    scene.render.filepath = '//renders/' + kind + '-'
    tracks = []

    def record(owner, prop, index=-1):
        def read():
            value = getattr(owner, prop)
            if index >= 0:
                return value[index]
            return value if isinstance(value, (int, float, bool)) else tuple(value)
        tracks.append((owner, prop, index, read, []))

    for obj in scene.objects:
        for prop in ('location', 'scale', 'rotation_euler', 'hide_render'):
            record(obj, prop)
        if obj.type == 'CURVE':
            for prop in ('bevel_depth', 'bevel_factor_start', 'bevel_factor_end'):
                record(obj.data, prop)
            if kind == 'tokens' and len(obj.data.splines[0].points)==73:
                for point in obj.data.splines[0].points:
                    record(point, 'co', 2)
    for mat in bpy.data.materials:
        if mat.node_tree and mat.node_tree.nodes.get('Principled BSDF'):
            record(mat.node_tree.nodes['Principled BSDF'].inputs['Base Color'], 'default_value')
    for f in range(frames):
        for update in animate:
            update(f/frames)
        for _, _, _, read, values in tracks:
            values.append(read())
    for owner, prop, index, _, values in tracks:
        if len(set(values)) == 1:
            continue
        for f,value in enumerate(values, 1):
            if index >= 0:
                getattr(owner,prop)[index] = value
            else:
                setattr(owner,prop,value)
            owner.keyframe_insert(data_path=prop, index=index, frame=f)
    scene.frame_set(1)
    for screen in bpy.data.screens:
        for area in screen.areas:
            if area.type == 'VIEW_3D':
                space = area.spaces.active
                space.region_3d.view_perspective = 'CAMERA'
                space.overlay.show_overlays = False
                space.shading.color_type = 'MATERIAL'
    bpy.ops.wm.save_as_mainfile(filepath=str(folder / (kind+'.blend')), compress=True)


{'gpu': gpu, 'cloud': cloud, 'agents': agents, 'tokens': tokens}[kind]()
if proof == ['--blend']:
    save_editable()
else:
    start = int(proof[0]) if proof else 0
    count = int(proof[1]) if len(proof)>1 else (1 if proof else frames)
    for frame in range(start, start+count):
        for update in animate:
            update(frame/frames)
        scene.render.filepath = str(folder / f'{frame:03d}.png')
        bpy.ops.render.render(write_still=True)
