"use client";

import { Component, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Canvas, useThree } from "@react-three/fiber";
import { Bounds, Center, ContactShadows, Environment, Html, OrbitControls, useGLTF } from "@react-three/drei";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { useLoader } from "@react-three/fiber";
import { Box, RotateCcw, Sparkles } from "lucide-react";
import * as THREE from "three";
import { BouncingLogo } from "@/components/BouncingLogo";

type ModelViewerProps = {
  modelUrl?: string;
  fullModelUrl?: string;
  meshIsHighFidelity?: boolean;
  warnings?: string[];
  busy?: boolean;
  busyLabel?: string;
  fromCache?: boolean;
  /** 0-1 overall progress, driven by the backend job's real `progress` field. */
  progress?: number;
  /** Ordered stage labels for the multi-stage tracker (replaces the old static "Hang tight" copy). */
  stages?: readonly string[];
  /** Index into `stages` of the currently active stage. */
  stageIndex?: number;
};

// A single, minimal status line for low-fidelity results so users know why
// quality is low and how to improve it. No badge, no long explanation.
function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function qualityNote(warnings?: string[]): string | null {
  if (!warnings?.length) return null;
  const credit = warnings.find((w) => /credit|insufficient|top up|quota|balance/i.test(w));
  if (credit) {
    return "Offline estimate. The cloud 3D provider is out of credits; add credits for a photoreal mesh.";
  }
  const local = warnings.find((w) => /silhouette|offline|no 3D API|stylized/i.test(w));
  if (local) {
    return "Offline estimate. Add a provider key for photoreal geometry.";
  }
  return null;
}

// HDRI image-based lighting is a pure visual enhancement (reflections/IBL on
// top of the studio lights below), fetched from drei's environment CDN. If
// that fetch fails - offline/no network - this boundary swallows the error
// silently so the viewer still renders with the studio lights alone, matching
// the "must always work offline" requirement the rest of the app relies on.
class HdriBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {}
  render() {
    if (this.state.failed) return null;
    return this.props.children;
  }
}

export function ModelViewer({
  modelUrl,
  fullModelUrl,
  meshIsHighFidelity,
  warnings,
  busy,
  busyLabel,
  fromCache,
  progress = 0,
  stages,
  stageIndex = 0
}: ModelViewerProps) {
  const [resetKey, setResetKey] = useState(0);
  const [fullReady, setFullReady] = useState(false);
  const extension = modelUrl?.split("?")[0].split(".").pop()?.toLowerCase();
  const canPreview = Boolean(modelUrl && ["glb", "gltf", "obj", "stl"].includes(extension ?? ""));
  const note = meshIsHighFidelity ? null : qualityNote(warnings);
  // A distinct full-res URL means we're showing the fast proxy first and
  // upgrading to the textured mesh in the background.
  const hasUpgrade = Boolean(fullModelUrl && fullModelUrl !== modelUrl);
  const refining = hasUpgrade && !fullReady && canPreview;

  // Reset the "full model loaded" flag during render (not in an effect) the
  // moment a new job's URLs show up, rather than via a setState-in-effect
  // that would trigger an extra cascading render.
  const modelKey = `${modelUrl ?? ""}|${fullModelUrl ?? ""}`;
  const [trackedModelKey, setTrackedModelKey] = useState(modelKey);
  if (modelKey !== trackedModelKey) {
    setTrackedModelKey(modelKey);
    setFullReady(false);
  }

  const handleFullLoaded = useCallback(() => setFullReady(true), []);

  return (
    <section className="rounded-card border border-line bg-card p-4 shadow-card sm:p-5">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-muted">3D preview</h2>
        <button
          type="button"
          onClick={() => setResetKey((value) => value + 1)}
          disabled={!canPreview}
          className="group inline-flex items-center gap-1.5 rounded-full border border-line bg-card px-3 py-1.5 text-xs font-medium text-muted transition duration-200 hover:border-accent/40 hover:text-ink disabled:opacity-40"
        >
          <RotateCcw className="h-3.5 w-3.5 transition-transform duration-500 group-hover:-rotate-180" aria-hidden />
          Reset view
        </button>
      </div>

      {canPreview && fromCache && (
        <p className="mb-3 text-xs leading-5 text-muted">Loaded instantly from your local cache - no re-processing needed.</p>
      )}
      {canPreview && note && <p className="mb-3 text-xs leading-5 text-muted">{note}</p>}

      <div className="relative h-[480px] touch-none overflow-hidden rounded-[14px] border border-line bg-bone">
        {canPreview && modelUrl ? (
          <Canvas
            key={`${modelUrl}-${resetKey}`}
            shadows="soft"
            // near/far kept at a ~1:1000 ratio (not 1:100000 like before) so the
            // depth buffer has enough precision to avoid z-fighting on thin
            // reconstructed shells; normalized job meshes are a few units across
            // at most, so 50 units of far plane is ample headroom.
            camera={{ position: [2.8, 2.2, 3.4], fov: 45, near: 0.05, far: 50 }}
            dpr={[1, 1.75]}
            gl={{ antialias: true, powerPreference: "high-performance", toneMapping: THREE.NeutralToneMapping }}
            performance={{ min: 0.5 }}
          >
            <color attach="background" args={["#f4f2ec"]} />
            {/* Studio-style lighting is the offline-safe baseline; the HDRI
                environment below (best-effort) adds reflections on top. */}
            <hemisphereLight args={["#ffffff", "#c8c2b4", 1.1]} />
            <ambientLight intensity={0.45} />
            <directionalLight
              position={[5, 8, 6]}
              intensity={2.1}
              castShadow
              shadow-mapSize={[1024, 1024]}
              shadow-camera-left={-2.5}
              shadow-camera-right={2.5}
              shadow-camera-top={2.5}
              shadow-camera-bottom={-2.5}
              shadow-camera-near={0.5}
              shadow-camera-far={12}
              // A small bias + normalBias trades a hair of contact-shadow
              // accuracy for eliminating shadow-acne/peter-panning artifacts
              // (light bleeding through thin reconstructed geometry).
              shadow-bias={-0.0005}
              shadow-normalBias={0.02}
            />
            <directionalLight position={[-6, 3, -4]} intensity={0.7} />
            <Suspense fallback={null}>
              <HdriBoundary>
                <Environment preset="apartment" background={false} environmentIntensity={0.5} />
              </HdriBoundary>
            </Suspense>
            <Suspense fallback={<LoaderFallback />}>
              <Bounds fit observe margin={1.2}>
                <Center>
                  <Model
                    url={modelUrl}
                    fullUrl={hasUpgrade ? fullModelUrl : undefined}
                    extension={extension ?? ""}
                    onFullLoaded={handleFullLoaded}
                  />
                </Center>
              </Bounds>
            </Suspense>
            <gridHelper args={[6, 24, "#d8d3c8", "#e7e3d9"]} position={[0, -0.02, 0]} />
            {/* Soft grounded contact shadow doubles as a cheap ambient-occlusion
                cue under the model, without the cost of real SSAO. */}
            <ContactShadows position={[0, -0.015, 0]} opacity={0.55} scale={8} blur={2.4} far={4} resolution={512} color="#2a2015" />
            <OrbitControls
              makeDefault
              enableDamping
              dampingFactor={0.08}
              enableRotate
              enableZoom
              enablePan
              minPolarAngle={0}
              maxPolarAngle={Math.PI}
              // Bounded zoom: close enough to inspect detail without crossing
              // the near clipping plane into the geometry, far enough out to
              // frame the whole object but never lose it to the horizon.
              minDistance={1.1}
              maxDistance={14}
            />
          </Canvas>
        ) : busy ? (
          <>
            <BouncingLogo size={64} />
            <div className="relative z-10 flex h-full w-full flex-col items-center justify-center gap-4 px-6 text-center">
              <p className="text-base font-semibold text-ink">{busyLabel ?? "Working on it"}</p>

              <div className="w-full max-w-xs">
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-line">
                  <div
                    className="h-full rounded-full bg-accent transition-all duration-500 ease-out"
                    style={{ width: `${Math.round(clamp01(progress) * 100)}%` }}
                  />
                </div>
                <p className="mt-1.5 text-xs font-medium text-muted">{Math.round(clamp01(progress) * 100)}%</p>
              </div>

              {stages && stages.length > 0 && (
                <ol className="flex w-full max-w-xs flex-col gap-1 text-left">
                  {stages.map((stage, index) => (
                    <li
                      key={stage}
                      className={`flex items-center gap-2 text-xs ${
                        index === stageIndex
                          ? "font-semibold text-ink"
                          : index < stageIndex
                            ? "text-muted"
                            : "text-muted/45"
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          index <= stageIndex ? "bg-accent" : "bg-line"
                        }`}
                        aria-hidden
                      />
                      {stage}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </>
        ) : (
          <div className="flex h-full flex-col items-center justify-center px-6 text-center">
            <Box className="mb-3 h-9 w-9 text-muted/60" aria-hidden />
            <p className="text-base font-semibold text-ink">Your model shows up here</p>
            <p className="mt-1.5 max-w-sm text-sm leading-6 text-muted">
              Add some photos above and make a model. Once it&apos;s ready you can spin it around and download it.
            </p>
          </div>
        )}

        {refining && (
          <div className="pointer-events-none absolute bottom-3 right-3 z-10 inline-flex items-center gap-1.5 rounded-full bg-ink/85 px-3 py-1.5 text-xs font-medium text-white shadow-lg backdrop-blur">
            <Sparkles className="h-3.5 w-3.5 animate-pulse" aria-hidden />
            Refining full detail…
          </div>
        )}
      </div>
    </section>
  );
}

function Model({
  url,
  fullUrl,
  extension,
  onFullLoaded
}: {
  url: string;
  fullUrl?: string;
  extension: string;
  onFullLoaded?: () => void;
}) {
  if (extension === "glb" || extension === "gltf")
    return <GltfProgressive proxyUrl={url} fullUrl={fullUrl} onFullLoaded={onFullLoaded} />;
  if (extension === "obj") return <ObjModel url={url} />;
  if (extension === "stl") return <StlModel url={url} />;
  return null;
}

// Frees GPU-side buffers/programs for a subtree. Safe to call even if the
// same geometry/material is rendered again later: three.js re-uploads on the
// next draw call rather than treating a disposed resource as permanently gone.
function disposeMaterial(material: THREE.Material | THREE.Material[] | null | undefined) {
  const materials = Array.isArray(material) ? material : material ? [material] : [];
  materials.forEach((mat) => {
    Object.values(mat as unknown as Record<string, unknown>).forEach((value) => {
      if (value instanceof THREE.Texture) value.dispose();
    });
    mat.dispose();
  });
}

function disposeObject3D(root: THREE.Object3D | null | undefined) {
  if (!root) return;
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry?.dispose();
    disposeMaterial(mesh.material);
  });
}

// Turn on per-vertex colors when a mesh carries a COLOR_0 attribute (Hunyuan3D
// and the local silhouette engine both bake color into vertices), promote every
// material to MeshPhysicalMaterial (so it responds to the HDRI environment/
// clearcoat), fix texture aspect/sharpness, and make every material render
// both sides so reconstructed shells are never see-through.
function enrichObject(root: THREE.Object3D, maxAnisotropy = 1) {
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    const geometry = mesh.geometry as THREE.BufferGeometry | undefined;
    if (geometry && !geometry.attributes.normal) {
      geometry.computeVertexNormals();
    }
    const hasVertexColors = Boolean(geometry?.attributes?.color);
    const wasArray = Array.isArray(mesh.material);
    const materials = wasArray ? (mesh.material as THREE.Material[]) : [mesh.material as THREE.Material];

    const promoted = materials.map((material) => {
      const std = material as THREE.MeshStandardMaterial;
      if (!std) return material;

      const physical = std instanceof THREE.MeshPhysicalMaterial ? std : new THREE.MeshPhysicalMaterial().copy(std);

      physical.side = THREE.DoubleSide;
      if (hasVertexColors) physical.vertexColors = true;

      // Correct aspect ratio / distortion comes from the UVs baked into the
      // mesh itself (provider-side); here we just make sure the map is read
      // back at full sharpness at grazing angles instead of blurring.
      const map = physical.map;
      if (map) {
        map.colorSpace = THREE.SRGBColorSpace;
        map.anisotropy = maxAnisotropy;
        map.needsUpdate = true;
      }

      if (physical.normalMap) {
        physical.normalScale = physical.normalScale ?? new THREE.Vector2(1, 1);
      }

      // Only tame shininess / add a faint clearcoat on untextured
      // reconstructions; when a real texture map is present (e.g. Meshy PBR)
      // trust its authored material values so it renders at full clarity.
      if (!map) {
        if (physical.metalness !== undefined && physical.metalness > 0.5) physical.metalness = 0.1;
        physical.clearcoat = 0.12;
        physical.clearcoatRoughness = 0.45;
      }

      physical.needsUpdate = true;
      return physical;
    });

    mesh.material = wasArray ? promoted : promoted[0];
  });
}

// Show the lightweight proxy immediately (Suspense-loaded), then fetch the
// full-resolution textured GLB in the background and swap it in once ready.
function GltfProgressive({
  proxyUrl,
  fullUrl,
  onFullLoaded
}: {
  proxyUrl: string;
  fullUrl?: string;
  onFullLoaded?: () => void;
}) {
  const { gl } = useThree();
  const maxAnisotropy = gl.capabilities.getMaxAnisotropy();
  const proxy = useGLTF(proxyUrl);
  const proxyScene = useMemo(() => {
    const clone = proxy.scene.clone(true);
    enrichObject(clone, maxAnisotropy);
    return clone;
  }, [proxy.scene, maxAnisotropy]);

  const [fullScene, setFullScene] = useState<THREE.Object3D | null>(null);
  // Same render-time reset as above: drop the stale full-res scene the
  // instant fullUrl changes, without a setState-in-effect.
  const [trackedFullUrl, setTrackedFullUrl] = useState(fullUrl);
  if (fullUrl !== trackedFullUrl) {
    setTrackedFullUrl(fullUrl);
    setFullScene(null);
  }

  useEffect(() => {
    if (!fullUrl) return;
    let cancelled = false;
    const loader = new GLTFLoader();
    loader.load(
      fullUrl,
      (gltf) => {
        if (cancelled) {
          disposeObject3D(gltf.scene);
          return;
        }
        enrichObject(gltf.scene, maxAnisotropy);
        setFullScene(gltf.scene);
        onFullLoaded?.();
      },
      undefined,
      () => {
        // If the full mesh fails to load, keep showing the proxy.
        if (!cancelled) onFullLoaded?.();
      }
    );
    return () => {
      cancelled = true;
    };
  }, [fullUrl, onFullLoaded, maxAnisotropy]);

  // Once the full-resolution mesh is showing, the proxy is just dead weight
  // sitting on the GPU - release its buffers/textures immediately instead of
  // waiting for this component to unmount.
  useEffect(() => {
    if (fullScene) disposeObject3D(proxyScene);
  }, [fullScene, proxyScene]);

  // Final cleanup: whichever scene is showing when this viewer goes away
  // (new job, or the whole Canvas remounting) gets its GPU resources freed.
  useEffect(() => {
    return () => {
      disposeObject3D(proxyScene);
      disposeObject3D(fullScene);
    };
  }, [proxyScene, fullScene]);

  return <primitive object={fullScene ?? proxyScene} />;
}

function ObjModel({ url }: { url: string }) {
  const object = useLoader(OBJLoader, url);
  const prepared = useMemo(() => {
    const clone = object.clone(true);
    clone.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (!mesh.isMesh) return;
      const geometry = mesh.geometry as THREE.BufferGeometry;
      const hasVertexColors = Boolean(geometry?.attributes?.color);
      mesh.material = new THREE.MeshPhysicalMaterial({
        color: hasVertexColors ? "#ffffff" : "#b8b2a4",
        vertexColors: hasVertexColors,
        roughness: 0.65,
        metalness: 0.05,
        clearcoat: 0.15,
        clearcoatRoughness: 0.4,
        side: THREE.DoubleSide
      });
    });
    return clone;
  }, [object]);

  useEffect(() => () => disposeObject3D(prepared), [prepared]);

  return <primitive object={prepared} />;
}

function StlModel({ url }: { url: string }) {
  const geometry = useLoader(STLLoader, url);
  const hasVertexColors = Boolean(geometry.attributes?.color);
  const material = useMemo(
    () =>
      new THREE.MeshPhysicalMaterial({
        color: hasVertexColors ? "#ffffff" : "#a8a294",
        vertexColors: hasVertexColors,
        roughness: 0.68,
        metalness: 0.08,
        clearcoat: 0.15,
        clearcoatRoughness: 0.42,
        side: THREE.DoubleSide
      }),
    [hasVertexColors]
  );

  useEffect(() => () => material.dispose(), [material]);

  return <mesh geometry={geometry} material={material} rotation={[-Math.PI / 2, 0, 0]} castShadow receiveShadow />;
}

function LoaderFallback() {
  return (
    <Html center>
      <div className="rounded-md bg-ink/90 px-3 py-1.5 text-sm font-medium text-white shadow-lg">Loading model...</div>
    </Html>
  );
}
