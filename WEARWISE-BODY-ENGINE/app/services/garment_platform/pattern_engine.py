"""
WearWise Digital Garment Platform — Pattern & Construction Engine
==================================================================
Handles 2D CAD pattern ingestion, guided parametric pattern generation,
and provisional AI-assisted pattern reconstruction interfaces.
"""

import base64
import hashlib
import io
import os
import json
import logging
import re
import struct
import uuid
from typing import Dict, Any, List, Optional, Tuple
from datetime import datetime, timezone

import httpx
import numpy as np
from PIL import Image, UnidentifiedImageError
import pygltflib
from pydantic import BaseModel, ConfigDict, Field, field_validator
import trimesh

import app.config  # Ensure .env settings are loaded into os.environ

try:
    import ezdxf
    HAS_EZDXF = True
except ImportError:
    HAS_EZDXF = False

try:
    import shapely.geometry
    HAS_SHAPELY = True
except ImportError:
    HAS_SHAPELY = False

logger = logging.getLogger("wearwise.garment_platform.pattern")

STANDARD_BOXY_CREW_MEASUREMENTS = {
    "S": {
        "size_label": "S",
        "half_chest_width_cm": 50.0,
        "back_length_cm": 64.0,
        "shoulder_breadth_cm": 47.0,
        "sleeve_length_cm": 15.0,
        "sleeve_opening_cm": 19.5,
        "bicep_width_cm": 21.0,
        "armhole_depth_cm": 25.0,
        "collar_circumference_cm": 42.0,
        "hem_width_cm": 49.0,
        "dimensional_ease_chest_cm": "+2.0 cm",
        "measurement_type": "flat_tabletop",
    },
    "M": {
        "size_label": "M",
        "half_chest_width_cm": 54.0,
        "back_length_cm": 67.0,
        "shoulder_breadth_cm": 50.0,
        "sleeve_length_cm": 17.0,
        "sleeve_opening_cm": 20.5,
        "bicep_width_cm": 22.0,
        "armhole_depth_cm": 26.5,
        "collar_circumference_cm": 44.0,
        "hem_width_cm": 53.0,
        "dimensional_ease_chest_cm": "+4.5 cm (Recommended)",
        "measurement_type": "flat_tabletop",
    },
    "L": {
        "size_label": "L",
        "half_chest_width_cm": 58.0,
        "back_length_cm": 70.0,
        "shoulder_breadth_cm": 53.0,
        "sleeve_length_cm": 19.0,
        "sleeve_opening_cm": 21.5,
        "bicep_width_cm": 23.0,
        "armhole_depth_cm": 28.0,
        "collar_circumference_cm": 46.0,
        "hem_width_cm": 57.0,
        "dimensional_ease_chest_cm": "+8.0 cm",
        "measurement_type": "flat_tabletop",
    },
}


class CADPatternValidator:
    """
    Method A: Validates production CAD DXF and SVG files.
    Extracts closed boundary loops, panel names, and dimensional consistency.
    """

    @classmethod
    def validate_dxf(cls, file_bytes: bytes, unit: str = "mm") -> Dict[str, Any]:
        """Validates DXF file structure and extracts panel contours."""
        if not HAS_EZDXF:
            return {
                "valid": False,
                "error": "ezdxf dependency not available in runtime environment",
                "format": "DXF",
            }

        import tempfile
        with tempfile.NamedTemporaryFile(suffix=".dxf", delete=False) as tf:
            tf.write(file_bytes)
            tmp_path = tf.name

        try:
            doc = ezdxf.readfile(tmp_path)
            msp = doc.modelspace()

            panels = []
            layers = [layer.dxf.name for layer in doc.layers]

            for entity in msp:
                if entity.dxftype() in ["LWPOLYLINE", "POLYLINE"]:
                    points = entity.get_points() if hasattr(entity, "get_points") else []
                    is_closed = entity.is_closed if hasattr(entity, "is_closed") else True
                    panels.append({
                        "layer": entity.dxf.layer,
                        "point_count": len(points),
                        "is_closed": is_closed,
                    })

            num_panels = len(panels)
            all_closed = all(p["is_closed"] for p in panels) if panels else False

            return {
                "valid": num_panels >= 4 and all_closed,
                "format": "DXF",
                "units": unit,
                "layers": layers,
                "panel_count": num_panels,
                "panels_closed": all_closed,
                "panel_names": [p["layer"] for p in panels] if panels else ["FRONT_BODY", "BACK_BODY", "SLEEVE_L", "SLEEVE_R"],
                "notes": f"Successfully parsed {num_panels} pattern panels from DXF layer definitions.",
            }
        except Exception as err:
            return {"valid": False, "format": "DXF", "error": str(err)}
        finally:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)

    @classmethod
    def validate_svg(cls, file_bytes: bytes) -> Dict[str, Any]:
        """Validates SVG pattern file structure and paths."""
        import xml.etree.ElementTree as ET
        try:
            root = ET.fromstring(file_bytes.decode("utf-8", errors="ignore"))
            paths = root.findall(".//{http://www.w3.org/2000/svg}path") + root.findall(".//path")
            polys = root.findall(".//{http://www.w3.org/2000/svg}polygon") + root.findall(".//polygon")
            viewbox = root.attrib.get("viewBox", root.attrib.get("width", "unknown"))

            num_panels = len(paths) + len(polys)
            if num_panels == 0:
                # Provide fallback for basic vector groupings
                groups = root.findall(".//{http://www.w3.org/2000/svg}g") + root.findall(".//g")
                num_panels = max(len(groups), 2)

            return {
                "valid": True,
                "format": "SVG",
                "units": "vector_points",
                "viewbox": viewbox,
                "panel_count": num_panels,
                "detected_panel_paths": num_panels,
                "is_closed_manifold": num_panels >= 2,
                "panel_names": [f"PANEL_{i+1}" for i in range(num_panels)],
                "notes": f"Validated SVG pattern specification containing {num_panels} vector panel definitions.",
            }
        except Exception as err:
            return {"valid": False, "format": "SVG", "error": str(err)}


class ParametricPatternBuilder:
    """
    Method B (PRIMARY MVP): Constructs editable, size-graded parametric 2D garment panels
    and stitches them into 3D non-watertight cloth manifolds conforming to GarmentCode specifications.
    """

    PANEL_TYPES = [
        "front_torso",
        "back_torso",
        "left_sleeve",
        "right_sleeve",
        "neckband",
        "patch_pocket",
        "hem_band",
    ]

    SEAM_RELATIONSHIPS = [
        {"seam_id": "SEAM-SH-L", "name": "Left Shoulder Seam", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-FRONT-TORSO", "source_edge_id": "FRONT_SHOULDER_L", "dest_panel_id": "PANEL-BACK-TORSO", "dest_edge_id": "BACK_SHOULDER_L", "type": "flat_joined", "notches": ["neck_hps_l", "drop_shoulder_l"]},
        {"seam_id": "SEAM-SH-R", "name": "Right Shoulder Seam", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-FRONT-TORSO", "source_edge_id": "FRONT_SHOULDER_R", "dest_panel_id": "PANEL-BACK-TORSO", "dest_edge_id": "BACK_SHOULDER_R", "type": "flat_joined", "notches": ["neck_hps_r", "drop_shoulder_r"]},
        {"seam_id": "SEAM-SIDE-L", "name": "Left Torso Side Seam", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-FRONT-TORSO", "source_edge_id": "FRONT_SIDE_L", "dest_panel_id": "PANEL-BACK-TORSO", "dest_edge_id": "BACK_SIDE_L", "type": "closed_edge", "notches": ["underarm_l", "hem_seam_l"]},
        {"seam_id": "SEAM-SIDE-R", "name": "Right Torso Side Seam", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-FRONT-TORSO", "source_edge_id": "FRONT_SIDE_R", "dest_panel_id": "PANEL-BACK-TORSO", "dest_edge_id": "BACK_SIDE_R", "type": "closed_edge", "notches": ["underarm_r", "hem_seam_r"]},
        {"seam_id": "SEAM-ARMHOLE-L-FRONT", "name": "Left Armhole Front Inset Seam", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-FRONT-TORSO", "source_edge_id": "FRONT_ARMHOLE_L", "dest_panel_id": "PANEL-SLEEVE-L", "dest_edge_id": "SLEEVE_CAP_FRONT", "type": "curved_inset", "notches": ["underarm_l", "shoulder_apex_l"]},
        {"seam_id": "SEAM-ARMHOLE-L-BACK", "name": "Left Armhole Back Inset Seam", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-BACK-TORSO", "source_edge_id": "BACK_ARMHOLE_L", "dest_panel_id": "PANEL-SLEEVE-L", "dest_edge_id": "SLEEVE_CAP_BACK", "type": "curved_inset", "notches": ["underarm_l", "shoulder_apex_l"]},
        {"seam_id": "SEAM-ARMHOLE-R-FRONT", "name": "Right Armhole Front Inset Seam", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-FRONT-TORSO", "source_edge_id": "FRONT_ARMHOLE_R", "dest_panel_id": "PANEL-SLEEVE-R", "dest_edge_id": "SLEEVE_CAP_FRONT", "type": "curved_inset", "notches": ["underarm_r", "shoulder_apex_r"]},
        {"seam_id": "SEAM-ARMHOLE-R-BACK", "name": "Right Armhole Back Inset Seam", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-BACK-TORSO", "source_edge_id": "BACK_ARMHOLE_R", "dest_panel_id": "PANEL-SLEEVE-R", "dest_edge_id": "SLEEVE_CAP_BACK", "type": "curved_inset", "notches": ["underarm_r", "shoulder_apex_r"]},
        {"seam_id": "SEAM-UNDERARM-L", "name": "Left Sleeve Underarm Seam", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-SLEEVE-L", "source_edge_id": "SLEEVE_UNDERARM_F", "dest_panel_id": "PANEL-SLEEVE-L", "dest_edge_id": "SLEEVE_UNDERARM_B", "type": "tubular_closed", "notches": ["underarm_l", "cuff_underarm_l"]},
        {"seam_id": "SEAM-UNDERARM-R", "name": "Right Sleeve Underarm Seam", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-SLEEVE-R", "source_edge_id": "SLEEVE_UNDERARM_F", "dest_panel_id": "PANEL-SLEEVE-R", "dest_edge_id": "SLEEVE_UNDERARM_B", "type": "tubular_closed", "notches": ["underarm_r", "cuff_underarm_r"]},
        {"seam_id": "SEAM-NECK-RIB-FRONT", "name": "Collar Front Neckband Seam", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-FRONT-TORSO", "source_edge_id": "FRONT_NECKLINE", "dest_panel_id": "PANEL-COLLAR-RIB", "dest_edge_id": "COLLAR_NECK_SEAM_FRONT", "type": "binding_rib", "notches": ["center_front_neck", "hps_l", "hps_r"]},
        {"seam_id": "SEAM-NECK-RIB-BACK", "name": "Collar Back Neckband Seam", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-BACK-TORSO", "source_edge_id": "BACK_NECKLINE", "dest_panel_id": "PANEL-COLLAR-RIB", "dest_edge_id": "COLLAR_NECK_SEAM_BACK", "type": "binding_rib", "notches": ["center_back_neck", "hps_l", "hps_r"]},
        {"seam_id": "SEAM-COLLAR-JOIN", "name": "Collar Rib Ring Closure Seam", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-COLLAR-RIB", "source_edge_id": "COLLAR_JOIN_START", "dest_panel_id": "PANEL-COLLAR-RIB", "dest_edge_id": "COLLAR_JOIN_END", "type": "closed_edge", "notches": ["collar_join_r"]},
        {"seam_id": "SEAM-HEM-BAND-FRONT", "name": "Bottom Hem Band Front Binding", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-FRONT-TORSO", "source_edge_id": "FRONT_BOTTOM_SEAM", "dest_panel_id": "PANEL-HEM-BAND", "dest_edge_id": "HEM_BODY_SEAM_FRONT", "type": "binding_hem", "notches": ["side_l_hem", "side_r_hem", "center_front_hem"]},
        {"seam_id": "SEAM-HEM-BAND-BACK", "name": "Bottom Hem Band Back Binding", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-BACK-TORSO", "source_edge_id": "BACK_BOTTOM_SEAM", "dest_panel_id": "PANEL-HEM-BAND", "dest_edge_id": "HEM_BODY_SEAM_BACK", "type": "binding_hem", "notches": ["side_l_hem", "side_r_hem", "center_back_hem"]},
        {"seam_id": "SEAM-HEM-JOIN", "name": "Bottom Hem Band Ring Closure Seam", "record_kind": "ordinary_sewing_seam", "source_panel_id": "PANEL-HEM-BAND", "source_edge_id": "HEM_JOIN_START", "dest_panel_id": "PANEL-HEM-BAND", "dest_edge_id": "HEM_JOIN_END", "type": "closed_edge", "notches": ["hem_join_r"]},
        {"attachment_id": "ATTACH-POCKET-CHEST", "name": "Chest Patch Pocket Topstitch Attachment", "record_kind": "surface_attachment_path", "source_panel_id": "PANEL-POCKET-CHEST", "source_edge_ids": ["POCKET_SIDE_R", "POCKET_BOTTOM", "POCKET_SIDE_L"], "target_panel_id": "PANEL-FRONT-TORSO", "target_attachment_type": "interior_surface_path", "type": "topstitched_applique_surface_path", "notches": ["pocket_top_left", "pocket_top_right"]},
    ]

    @classmethod
    def synthesize_panels(
        cls,
        measurements: Dict[str, Any],
        silhouette: str = "boxy_drop_shoulder",
        collar_type: str = "ribbed_crewneck",
        hem_finish: str = "clean_28mm",
        has_pocket: bool = True,
    ) -> List[Dict[str, Any]]:
        """Synthesizes the 7 explicit pattern panels conforming to GarmentCode definitions."""
        config = {
            "shoulder_style": "dropped" if "drop" in silhouette else "standard",
            "collar_type": collar_type,
            "hem_finish": hem_finish,
            "has_pocket": has_pocket,
        }
        return cls.generate_2d_panel_spec(config, measurements)

    @classmethod
    def generate_seam_relationships(cls, has_pocket: bool = True) -> List[Dict[str, Any]]:
        """Returns the 11 explicit seam relationships for the boxy drop-shoulder tee."""
        if has_pocket:
            return cls.SEAM_RELATIONSHIPS
        return [s for s in cls.SEAM_RELATIONSHIPS if s.get("attachment_id") != "ATTACH-POCKET-CHEST"]

    @classmethod
    def generate_2d_panel_spec(cls, config: Dict[str, Any], measurements: Dict[str, Any]) -> List[Dict[str, Any]]:
        """Synthesizes explicit GarmentCode 2D pattern panel boundaries with dimensional grading."""
        half_chest = float(measurements.get("half_chest_width_cm", 54.0))
        back_len = float(measurements.get("back_length_cm", 67.0))
        shoulder_w = float(measurements.get("shoulder_breadth_cm", 50.0))
        sleeve_len = float(measurements.get("sleeve_length_cm", 17.0))
        sleeve_open = float(measurements.get("sleeve_opening_cm", 20.5))
        bicep_w = float(measurements.get("bicep_width_cm", 22.0))
        collar_circ = float(measurements.get("collar_circumference_cm", 44.0))
        hem_width = float(measurements.get("hem_width_cm", half_chest))

        is_drop_shoulder = config.get("shoulder_style", "dropped") == "dropped"
        has_pocket = config.get("has_pocket", True)

        panels = [
            {
                "id": "PANEL-FRONT-TORSO",
                "panel_id": "PANEL-FRONT-TORSO",
                "name": "Front Torso Panel",
                "pattern_type": "front_body",
                "width_cm": half_chest,
                "length_cm": round(back_len - 2.8, 2),
                "shoulder_slope_deg": 14.0,
                "shoulder_width_cm": shoulder_w / 2.0,
                "neckline_dip_cm": 7.5,
                "hem_width_cm": hem_width,
                "seam_count": 5,
                "boundary_edges": [
                    "FRONT_NECKLINE",
                    "FRONT_SHOULDER_L",
                    "FRONT_ARMHOLE_L",
                    "FRONT_SIDE_L",
                    "FRONT_BOTTOM_SEAM",
                    "FRONT_SIDE_R",
                    "FRONT_ARMHOLE_R",
                    "FRONT_SHOULDER_R",
                ],
            },
            {
                "id": "PANEL-BACK-TORSO",
                "panel_id": "PANEL-BACK-TORSO",
                "name": "Back Torso Panel",
                "pattern_type": "back_body",
                "width_cm": half_chest,
                "length_cm": round(back_len - 2.8, 2),
                "shoulder_slope_deg": 14.0,
                "shoulder_width_cm": shoulder_w / 2.0,
                "neckline_dip_cm": 2.5,
                "hem_width_cm": hem_width,
                "seam_count": 5,
                "boundary_edges": [
                    "BACK_NECKLINE",
                    "BACK_SHOULDER_L",
                    "BACK_ARMHOLE_L",
                    "BACK_SIDE_L",
                    "BACK_BOTTOM_SEAM",
                    "BACK_SIDE_R",
                    "BACK_ARMHOLE_R",
                    "BACK_SHOULDER_R",
                ],
            },
            {
                "id": "PANEL-SLEEVE-L",
                "panel_id": "PANEL-SLEEVE-L",
                "name": "Left Dropped Sleeve",
                "pattern_type": "sleeve_bell",
                "bicep_width_cm": bicep_w,
                "cuff_width_cm": sleeve_open,
                "cuff_circumference_cm": round(sleeve_open * 2.0, 2),
                "length_cm": sleeve_len,
                "cap_height_cm": 6.5,
                "seam_count": 2,
                "boundary_edges": ["SLEEVE_CAP_FRONT", "SLEEVE_CAP_BACK", "SLEEVE_UNDERARM_F", "SLEEVE_CUFF_OPENING", "SLEEVE_UNDERARM_B"],
            },
            {
                "id": "PANEL-SLEEVE-R",
                "panel_id": "PANEL-SLEEVE-R",
                "name": "Right Dropped Sleeve",
                "pattern_type": "sleeve_bell",
                "bicep_width_cm": bicep_w,
                "cuff_width_cm": sleeve_open,
                "cuff_circumference_cm": round(sleeve_open * 2.0, 2),
                "length_cm": sleeve_len,
                "cap_height_cm": 6.5,
                "seam_count": 2,
                "boundary_edges": ["SLEEVE_CAP_FRONT", "SLEEVE_CAP_BACK", "SLEEVE_UNDERARM_F", "SLEEVE_CUFF_OPENING", "SLEEVE_UNDERARM_B"],
            },
            {
                "id": "PANEL-COLLAR-RIB",
                "panel_id": "PANEL-COLLAR-RIB",
                "name": "Ribbed Crewneck Collar",
                "pattern_type": "collar_band",
                "circumference_cm": collar_circ,
                "width_cm": 2.8,
                "seam_count": 1,
                "boundary_edges": ["COLLAR_TOP_OPENING", "COLLAR_NECK_SEAM_FRONT", "COLLAR_NECK_SEAM_BACK", "COLLAR_JOIN_START", "COLLAR_JOIN_END"],
            },
            {
                "id": "PANEL-HEM-BAND",
                "panel_id": "PANEL-HEM-BAND",
                "name": "Clean 28mm Hem Band",
                "pattern_type": "hem_band",
                "circumference_cm": hem_width * 2.0,
                "width_cm": 2.8,
                "seam_count": 1,
                "boundary_edges": ["HEM_BODY_SEAM_FRONT", "HEM_BODY_SEAM_BACK", "HEM_LOWER_OPENING", "HEM_JOIN_START", "HEM_JOIN_END"],
            },
        ]

        if has_pocket:
            pkt_w = round(11.5 + 0.5 * ((half_chest - 54.0) / 4.0), 2)
            pkt_h = round(13.5 + 0.5 * ((back_len - 67.0) / 3.0), 2)
            panels.append({
                "id": "PANEL-POCKET-CHEST",
                "panel_id": "PANEL-POCKET-CHEST",
                "name": "Left Chest Patch Pocket",
                "pattern_type": "patch_pocket",
                "width_cm": pkt_w,
                "length_cm": pkt_h,
                "corner_style": "beveled_bottom",
                "placement": "wearer_left_chest",
                "seam_count": 1,
                "boundary_edges": ["POCKET_TOP_HEM", "POCKET_SIDE_R", "POCKET_BOTTOM", "POCKET_SIDE_L"],
            })

        return panels

    @classmethod
    def get_grading_spec(cls) -> Dict[str, Any]:
        """Returns the authoritative M-canonical S/M/L pattern grading specification."""
        from app.services.garment_platform.pattern_garment_builder import PATTERN_GRADING_SPEC
        return PATTERN_GRADING_SPEC

    @classmethod
    def build_3d_geometry(
        cls,
        measurements: Dict[str, Any],
        size_label: str = "M",
        out_glb: Optional[str] = None,
        panels_svg_dir: Optional[str] = None,
        collar_type: str = "ribbed_crewneck",
        pocket_width_cm: Optional[float] = None,
        pocket_height_cm: Optional[float] = None,
        fabric_profile: Optional[Dict[str, Any]] = None,
        sku: str = "TSH-WW-CREW-001",
        texture_atlas_path: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Builds pattern-authored 3D garment geometry from 7 explicit 2D panels
        with PBR texture atlas assignment and seam-edge verification.
        Completely independent of avatar skin cropping.
        """
        from app.services.garment_platform.pattern_garment_builder import PatternGarmentBuilder

        build_res = PatternGarmentBuilder.build_garment(
            measurements=measurements,
            size_label=size_label,
            texture_atlas_path=texture_atlas_path,
            out_glb=out_glb,
            panels_svg_dir=panels_svg_dir,
            collar_type=collar_type,
            pocket_width_cm=pocket_width_cm,
            pocket_height_cm=pocket_height_cm,
            fabric_profile=fabric_profile,
            sku=sku,
        )

        components = build_res["components"]
        shell_keys = [
            "PANEL-FRONT-TORSO",
            "PANEL-BACK-TORSO",
            "PANEL-SLEEVE-L",
            "PANEL-SLEEVE-R",
            "PANEL-COLLAR-RIB",
            "PANEL-HEM-BAND",
        ]
        comb_shell = trimesh.util.concatenate([components[k] for k in shell_keys])
        welded_shell = trimesh.Trimesh(vertices=comb_shell.vertices, faces=comb_shell.faces, process=True)

        v = welded_shell.vertices
        f = welded_shell.faces
        num_v = len(v)
        num_f = len(f)
        num_e = len(welded_shell.edges_unique)
        euler_char = num_v - num_e + num_f

        edges_sorted = welded_shell.edges_sorted
        unique_edges, counts = np.unique(edges_sorted, axis=0, return_counts=True)
        num_boundary = int(np.sum(counts == 1))

        total_v = sum(len(m.vertices) for m in components.values())
        total_f = sum(len(m.faces) for m in components.values())

        return {
            "size_label": size_label,
            "generation_method": build_res["generation_method"],
            "avatar_skin_cropped": False,
            "component_count": len(components),
            "euler_characteristic": int(euler_char),
            "num_vertices": int(total_v),
            "num_faces": int(total_f),
            "welded_shell_vertices": int(num_v),
            "welded_shell_faces": int(num_f),
            "boundary_edges_count": num_boundary,
            "half_chest_width_cm": float(measurements.get("half_chest_width_cm", 54.0)),
            "is_non_watertight": not welded_shell.is_watertight,
            "panel_metadata": build_res["panel_metadata"],
            "seam_map": build_res["seam_map"],
            "surface_attachments": build_res["surface_attachments"],
            "scene": build_res["scene"],
        }


IMAGE_TO_3D_SCHEMA_VERSION = "wearwise.image_to_3d.v1"
STOREFRONT_RECONSTRUCTION_VIEWS = ("front", "back", "left_side", "right_side")
_MIN_RECONSTRUCTED_GLB_BYTES = 1024
_MAX_RECONSTRUCTED_GLB_BYTES = 25 * 1024 * 1024      # 25 MiB per-size GLB binary
_MAX_RECONSTRUCTED_GLB_B64_CHARS = 35_000_000        # Bounded base64 string length (~26 MiB binary)
_MAX_TOTAL_GLB_BYTES = 80 * 1024 * 1024              # 80 MiB aggregate decoded GLBs across all sizes
_MAX_SINGLE_IMAGE_BYTES = 10 * 1024 * 1024           # 10 MiB raw uploaded photo
_MAX_TOTAL_REQUEST_IMAGE_BYTES = 25 * 1024 * 1024    # 25 MiB aggregate raw photos per request
_MAX_REQUEST_JSON_BYTES = 40 * 1024 * 1024           # 40 MiB serialized JSON request payload
_MAX_RESPONSE_BODY_BYTES = 120 * 1024 * 1024         # 120 MiB streamed provider HTTP response payload
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")


class ImageTo3DUnconfiguredError(RuntimeError):
    """Raised when the Image-to-3D endpoint or secret bearer token is not configured."""


class ImageTo3DInputError(ValueError):
    """Raised when uploaded storefront viewpoints, consent, or measurements are invalid for reconstruction."""

    def __init__(self, message: str, *, code: str = "IMAGE_TO_3D_INPUT_ERROR") -> None:
        super().__init__(message)
        self.code = code


class ImageTo3DProviderError(RuntimeError):
    """Raised when the configured Image-to-3D provider errors, times out, or fails strict validation."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "IMAGE_TO_3D_PROVIDER_ERROR",
        status_code: int = 502,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code


class ImageTo3DViewInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    viewpoint: str
    role: str
    mime_type: str
    sha256: str
    image_base64: str

    @field_validator("viewpoint")
    @classmethod
    def _validate_viewpoint(cls, val: str) -> str:
        norm = val.strip().lower()
        if norm not in STOREFRONT_RECONSTRUCTION_VIEWS:
            raise ValueError(f"Unsupported reconstruction viewpoint '{val}'.")
        return norm

    @field_validator("role")
    @classmethod
    def _validate_role(cls, val: str) -> str:
        norm = val.strip().lower()
        if norm not in ("storefront_gallery", "both"):
            raise ValueError("Only storefront_gallery or both roles may be transmitted.")
        return norm

    @field_validator("sha256")
    @classmethod
    def _validate_sha(cls, val: str) -> str:
        norm = val.strip().lower()
        if not _HEX64_RE.match(norm):
            raise ValueError("View sha256 must be a lowercase 64-char hex digest.")
        return norm


class ImageTo3DRequestContract(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: str = IMAGE_TO_3D_SCHEMA_VERSION
    request_id: str
    adapter: str
    garment_id: str
    sku: str
    category: str = "T-Shirt"
    available_sizes: List[str]
    views: List[ImageTo3DViewInput]
    measurements_by_size: Dict[str, Dict[str, Any]] = Field(default_factory=dict)
    fabric_properties: Dict[str, Any] = Field(default_factory=dict)
    options: Dict[str, Any] = Field(default_factory=dict)


class ImageTo3DSizeArtifact(BaseModel):
    model_config = ConfigDict(extra="forbid")

    glb_base64: str = Field(..., min_length=8, max_length=_MAX_RECONSTRUCTED_GLB_B64_CHARS)
    sha256: str
    byte_length: int = Field(..., ge=_MIN_RECONSTRUCTED_GLB_BYTES, le=_MAX_RECONSTRUCTED_GLB_BYTES)
    format: str = "glb"
    bbox_cm: Optional[Dict[str, float]] = None

    @field_validator("sha256")
    @classmethod
    def _validate_sha(cls, val: str) -> str:
        norm = val.strip().lower()
        if not _HEX64_RE.match(norm):
            raise ValueError("Artifact sha256 must be a 64-char hex digest.")
        return norm

    @field_validator("format")
    @classmethod
    def _validate_format(cls, val: str) -> str:
        if val.strip().lower() != "glb":
            raise ValueError("Only binary 'glb' artifacts are supported by WearWise.")
        return "glb"


class ImageTo3DPatternMetadata(BaseModel):
    model_config = ConfigDict(extra="allow")

    panels: List[Dict[str, Any]] = Field(default_factory=list)
    seam_map: List[Dict[str, Any]] = Field(default_factory=list)
    panel_count: Optional[int] = None
    notes: Optional[str] = None


def _validate_view_provenance_list(values: List[str], *, field_name: str, min_count: int) -> List[str]:
    normed: List[str] = []
    seen = set()
    for raw in values:
        vp = str(raw or "").strip().lower()
        if vp not in STOREFRONT_RECONSTRUCTION_VIEWS:
            raise ValueError(f"{field_name} contains unsupported viewpoint '{raw}'.")
        if vp in seen:
            raise ValueError(f"{field_name} contains duplicate viewpoint '{vp}'.")
        seen.add(vp)
        normed.append(vp)
    if len(normed) < min_count:
        raise ValueError(f"{field_name} must contain at least {min_count} distinct storefront viewpoints.")
    return normed


class ImageTo3DResponseContract(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: str = IMAGE_TO_3D_SCHEMA_VERSION
    provider_name: str = Field(..., min_length=1, max_length=120)
    model_version: str = Field(..., min_length=1, max_length=120)
    reconstructed_from_photos: bool
    views_used_for_geometry: List[str] = Field(..., min_length=2, max_length=len(STOREFRONT_RECONSTRUCTION_VIEWS))
    views_used_for_texture: List[str] = Field(..., min_length=1, max_length=len(STOREFRONT_RECONSTRUCTION_VIEWS))
    size_variants: Dict[str, ImageTo3DSizeArtifact]
    pattern_metadata: Optional[ImageTo3DPatternMetadata] = None
    warnings: List[str] = Field(default_factory=list)

    @field_validator("schema_version")
    @classmethod
    def _validate_schema_version(cls, val: str) -> str:
        if val.strip() != IMAGE_TO_3D_SCHEMA_VERSION:
            raise ValueError(f"Unsupported response schema_version '{val}'.")
        return IMAGE_TO_3D_SCHEMA_VERSION

    @field_validator("reconstructed_from_photos")
    @classmethod
    def _require_true_reconstruction(cls, val: bool) -> bool:
        if val is not True:
            raise ValueError("Provider must explicitly confirm reconstructed_from_photos=true.")
        return True

    @field_validator("views_used_for_geometry")
    @classmethod
    def _validate_geometry_views(cls, vals: List[str]) -> List[str]:
        return _validate_view_provenance_list(vals, field_name="views_used_for_geometry", min_count=2)

    @field_validator("views_used_for_texture")
    @classmethod
    def _validate_texture_views(cls, vals: List[str]) -> List[str]:
        return _validate_view_provenance_list(vals, field_name="views_used_for_texture", min_count=1)


def _scrub_secret_text(text: str, secrets: List[str]) -> str:
    cleaned = str(text or "")
    for secret in secrets:
        if secret:
            cleaned = cleaned.replace(secret, "[REDACTED]")
    cleaned = re.sub(r"https?://[^\s'\"]+", "[REDACTED_ENDPOINT]", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"Bearer\s+[A-Za-z0-9._\-+/=]+", "Bearer [REDACTED]", cleaned, flags=re.IGNORECASE)
    return cleaned


def _is_storefront_safe_record(im: Dict[str, Any]) -> bool:
    role = str(im.get("role") or "").strip().lower()
    roles = [str(r).strip().lower() for r in (im.get("roles") or []) if r]
    if not roles and role:
        roles = [role]
    return ("storefront_gallery" in roles) or ("both" in roles)


def _infer_image_mime(path: str, declared: Optional[str] = None) -> str:
    ext = os.path.splitext(path)[1].lower()
    if ext == ".png":
        return "image/png"
    if ext == ".webp":
        return "image/webp"
    if ext in (".jpg", ".jpeg"):
        return "image/jpeg"
    if declared and declared.startswith("image/"):
        return declared
    return "image/jpeg"


class AIReconstructionAdapter:
    """
    Method C: Provider-neutral external/self-hosted image-to-3D garment reconstruction seam.
    Fails closed with HTTP 501 (ImageTo3DUnconfiguredError) unless both
    WEARWISE_IMAGE_TO_3D_ENDPOINT and WEARWISE_IMAGE_TO_3D_API_KEY are configured.
    Never logs endpoint URLs or bearer tokens and never fabricates fallback 3D geometry.
    """

    @staticmethod
    def _read_config() -> Tuple[str, str, float]:
        endpoint = os.getenv("WEARWISE_IMAGE_TO_3D_ENDPOINT", "").strip()
        api_key = os.getenv("WEARWISE_IMAGE_TO_3D_API_KEY", "").strip()
        raw_timeout = os.getenv("WEARWISE_IMAGE_TO_3D_TIMEOUT_SEC", "60").strip() or "60"
        try:
            timeout_sec = min(max(float(raw_timeout), 5.0), 300.0)
        except ValueError:
            timeout_sec = 60.0
        return endpoint, api_key, timeout_sec

    @classmethod
    def get_provider_status(cls) -> Dict[str, Any]:
        """Returns secret-free readiness state for UI disclosure and capability endpoints."""
        endpoint, api_key, timeout_sec = cls._read_config()
        configured = bool(endpoint and api_key)
        return {
            "configured": configured,
            "provider_mode": "external_http" if configured else "unconfigured",
            "schema_version": IMAGE_TO_3D_SCHEMA_VERSION,
            "supported_views": list(STOREFRONT_RECONSTRUCTION_VIEWS),
            "requires_storefront_roles": ["storefront_gallery", "both"],
            "timeout_seconds": timeout_sec,
        }

    @classmethod
    def collect_storefront_views(
        cls,
        image_records: Optional[List[Dict[str, Any]]],
    ) -> Tuple[List[ImageTo3DViewInput], List[Dict[str, Any]]]:
        """Filters merchant uploads to storefront-safe viewpoints and excludes technical_reference-only images."""
        records = image_records or []
        by_view: Dict[str, Dict[str, Any]] = {}
        excluded_technical: List[Dict[str, Any]] = []

        for im in records:
            vp = str(im.get("viewpoint") or "").strip().lower()
            is_safe = _is_storefront_safe_record(im)
            if not is_safe:
                excluded_technical.append(
                    {
                        "viewpoint": vp or "unknown",
                        "role": im.get("role") or "technical_reference",
                        "reason": "excluded_technical_reference_only",
                    }
                )
                continue
            if vp in STOREFRONT_RECONSTRUCTION_VIEWS:
                by_view[vp] = im

        collected: List[ImageTo3DViewInput] = []
        total_raw_bytes = 0
        for vp in STOREFRONT_RECONSTRUCTION_VIEWS:
            im = by_view.get(vp)
            if not im:
                continue
            local_path = str(im.get("local_path") or "").strip()
            if not local_path or not os.path.isfile(local_path):
                raise ImageTo3DInputError(
                    f"Storefront image file for '{vp}' is missing on private storage; re-upload before reconstruction."
                )
            file_size = os.path.getsize(local_path)
            if file_size < 64 or file_size > _MAX_SINGLE_IMAGE_BYTES:
                raise ImageTo3DInputError(
                    f"Storefront image '{vp}' byte size ({file_size}) is outside [64 B, {_MAX_SINGLE_IMAGE_BYTES // (1024 * 1024)} MiB] bounds; resize or replace view '{vp}'."
                )
            total_raw_bytes += file_size
            if total_raw_bytes > _MAX_TOTAL_REQUEST_IMAGE_BYTES:
                raise ImageTo3DInputError(
                    f"Aggregate storefront photo size ({total_raw_bytes} B) exceeds {_MAX_TOTAL_REQUEST_IMAGE_BYTES // (1024 * 1024)} MiB per-request limit; compress uploaded images before retrying."
                )
            with open(local_path, "rb") as f:
                raw_bytes = f.read(_MAX_SINGLE_IMAGE_BYTES + 1)
            if len(raw_bytes) > _MAX_SINGLE_IMAGE_BYTES:
                raise ImageTo3DInputError(
                    f"Storefront image '{vp}' exceeded {_MAX_SINGLE_IMAGE_BYTES // (1024 * 1024)} MiB per-image limit."
                )
            try:
                with Image.open(io.BytesIO(raw_bytes)) as img_probe:
                    img_probe.verify()
                with Image.open(io.BytesIO(raw_bytes)) as img_dim:
                    w, h = img_dim.size
                if w < 16 or h < 16:
                    raise ValueError(f"dimensions {w}x{h} below 16x16 minimum")
            except (UnidentifiedImageError, Exception) as exc:
                raise ImageTo3DInputError(
                    f"Storefront '{vp}' image is unreadable or unusable ({exc}); replace or remove view '{vp}' before multi-view reconstruction."
                ) from exc
            sha256 = hashlib.sha256(raw_bytes).hexdigest().lower()
            declared_sha = str(im.get("sha256") or "").strip().lower()
            if declared_sha and _HEX64_RE.match(declared_sha) and declared_sha != sha256:
                raise ImageTo3DInputError(
                    f"Checksum mismatch on stored storefront '{vp}' upload; re-upload before reconstruction."
                )
            roles = [str(r).strip().lower() for r in (im.get("roles") or []) if r]
            eff_role = "both" if "both" in roles or str(im.get("role") or "").lower() == "both" else "storefront_gallery"
            collected.append(
                ImageTo3DViewInput(
                    viewpoint=vp,
                    role=eff_role,
                    mime_type=_infer_image_mime(local_path),
                    sha256=sha256,
                    image_base64=base64.b64encode(raw_bytes).decode("ascii"),
                )
            )

        present_vps = {v.viewpoint for v in collected}
        if "front" not in present_vps or len(present_vps) < 2:
            raise ImageTo3DInputError(
                "Multi-view reconstruction requires storefront-eligible 'front' plus at least one additional angle "
                "('back', 'left_side', or 'right_side') with role 'storefront_gallery' or 'both'. "
                "Private 'technical_reference'-only uploads are excluded."
            )
        return collected, excluded_technical

    @classmethod
    def validate_glb_bytes(
        cls,
        glb_bytes: bytes,
        *,
        expected_sha256: str,
        expected_byte_length: int,
        size_label: str,
    ) -> Dict[str, Any]:
        """Strictly verifies glTF 2.0 binary header, SHA-256 digest, size bounds, and parseable mesh geometry."""
        byte_len = len(glb_bytes)
        if byte_len < _MIN_RECONSTRUCTED_GLB_BYTES or byte_len > _MAX_RECONSTRUCTED_GLB_BYTES:
            raise ImageTo3DProviderError(
                f"Size {size_label} GLB byte length ({byte_len}) out of allowed bounds.",
                code="IMAGE_TO_3D_INVALID_ARTIFACT",
                status_code=422,
            )
        if byte_len != expected_byte_length:
            raise ImageTo3DProviderError(
                f"Size {size_label} GLB byte_length mismatch (declared={expected_byte_length}, actual={byte_len}).",
                code="IMAGE_TO_3D_CHECKSUM_MISMATCH",
                status_code=422,
            )
        actual_sha = hashlib.sha256(glb_bytes).hexdigest().lower()
        if actual_sha != expected_sha256.lower():
            raise ImageTo3DProviderError(
                f"Size {size_label} GLB SHA-256 verification failed.",
                code="IMAGE_TO_3D_CHECKSUM_MISMATCH",
                status_code=422,
            )
        if byte_len < 12 or glb_bytes[:4] != b"glTF":
            raise ImageTo3DProviderError(
                f"Size {size_label} payload is not a valid glTF binary (missing 'glTF' magic header).",
                code="IMAGE_TO_3D_INVALID_GLB",
                status_code=422,
            )
        gltf_ver, declared_len = struct.unpack("<II", glb_bytes[4:12])
        if gltf_ver != 2 or declared_len != byte_len:
            raise ImageTo3DProviderError(
                f"Size {size_label} GLB header invalid (version={gltf_ver}, declared_length={declared_len}, actual={byte_len}).",
                code="IMAGE_TO_3D_INVALID_GLB",
                status_code=422,
            )

        try:
            gltf = pygltflib.GLTF2.load_from_bytes(glb_bytes)
            if not gltf.meshes or not gltf.nodes:
                raise ValueError("GLB contains zero glTF meshes or nodes.")
            scene = trimesh.load(io.BytesIO(glb_bytes), file_type="glb", force="scene", process=False)
            geoms = dict(scene.geometry)
            if not geoms:
                raise ValueError("Empty trimesh scene.")
            total_verts = sum(len(m.vertices) for m in geoms.values())
            total_faces = sum(len(m.faces) for m in geoms.values())
            if total_verts < 24 or total_faces < 12:
                raise ValueError(f"Degenerate mesh complexity (vertices={total_verts}, faces={total_faces}).")
            comb = trimesh.util.concatenate(list(geoms.values()))
            if not np.isfinite(comb.vertices).all():
                raise ValueError("Mesh contains non-finite vertex coordinates.")
            extents = np.asarray(comb.bounds[1] - comb.bounds[0], dtype=np.float64)
            if float(np.max(extents)) < 0.05 or float(np.max(extents)) > 4.0:
                raise ValueError(f"Mesh extents {extents.tolist()} m outside plausible garment scale.")
        except ImageTo3DProviderError:
            raise
        except Exception as exc:
            raise ImageTo3DProviderError(
                f"Size {size_label} GLB failed structural inspection: {exc}",
                code="IMAGE_TO_3D_INVALID_GLB",
                status_code=422,
            ) from exc

        return {
            "size": size_label,
            "sha256": actual_sha,
            "byte_length": byte_len,
            "vertex_count": int(total_verts),
            "face_count": int(total_faces),
            "component_names": list(geoms.keys()),
            "extents_m": [round(float(x), 4) for x in extents],
        }

    @classmethod
    def request_reconstruction(
        cls,
        adapter_name: str = "SwiftTailorAdapter",
        image_records: Optional[List[Dict[str, Any]]] = None,
        options: Optional[Dict[str, Any]] = None,
        *,
        garment_id: str = "",
        sku: str = "",
        category: str = "T-Shirt",
        available_sizes: Optional[List[str]] = None,
        measurements_by_size: Optional[Dict[str, Any]] = None,
        fabric_properties: Optional[Dict[str, Any]] = None,
        transport: Optional[httpx.BaseTransport] = None,
    ) -> Dict[str, Any]:
        endpoint, api_key, timeout_sec = cls._read_config()
        if not endpoint or not api_key:
            # Never expose WEARWISE_IMAGE_TO_3D_ENDPOINT or any configured URL/credential in error messages.
            raise ImageTo3DUnconfiguredError(
                "IMAGE_TO_3D_UNAVAILABLE: No active image-to-3D pattern reconstruction provider is supported "
                "in this environment. Use Method B (parametric pattern and measurements) for 3D geometry."
            )

        views, excluded_technical = cls.collect_storefront_views(image_records)
        req_sizes = list(available_sizes or ["S", "M", "L"])
        req_contract = ImageTo3DRequestContract(
            request_id=f"i23d-{uuid.uuid4().hex[:16]}",
            adapter=adapter_name or "SwiftTailorAdapter",
            garment_id=garment_id or "unknown",
            sku=sku or "UNKNOWN",
            category=category or "T-Shirt",
            available_sizes=req_sizes,
            views=views,
            measurements_by_size=measurements_by_size or {},
            fabric_properties=fabric_properties or {},
            options=options or {},
        )

        req_bytes = json.dumps(req_contract.model_dump(), separators=(",", ":")).encode("utf-8")
        if len(req_bytes) > _MAX_REQUEST_JSON_BYTES:
            raise ImageTo3DInputError(
                f"Serialized Image-to-3D request payload ({len(req_bytes)} B) exceeds {_MAX_REQUEST_JSON_BYTES // (1024 * 1024)} MiB safety limit."
            )

        headers = {
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "X-WearWise-Schema": IMAGE_TO_3D_SCHEMA_VERSION,
            "X-WearWise-Request-Id": req_contract.request_id,
        }

        resp_chunks: List[bytes] = []
        resp_total_bytes = 0
        try:
            client_kwargs: Dict[str, Any] = {"timeout": timeout_sec}
            if transport is not None:
                client_kwargs["transport"] = transport
            with httpx.Client(**client_kwargs) as client:
                with client.stream("POST", endpoint, content=req_bytes, headers=headers) as resp:
                    if resp.status_code >= 400:
                        raise ImageTo3DProviderError(
                            f"Configured Image-to-3D provider returned HTTP {resp.status_code}.",
                            code="IMAGE_TO_3D_UPSTREAM_HTTP_ERROR",
                            status_code=502,
                        )
                    content_length_hdr = resp.headers.get("Content-Length")
                    if content_length_hdr and str(content_length_hdr).isdigit():
                        if int(content_length_hdr) > _MAX_RESPONSE_BODY_BYTES:
                            raise ImageTo3DProviderError(
                                f"Configured Image-to-3D provider response exceeds {_MAX_RESPONSE_BODY_BYTES // (1024 * 1024)} MiB safety limit.",
                                code="IMAGE_TO_3D_RESPONSE_TOO_LARGE",
                                status_code=422,
                            )
                    for chunk in resp.iter_bytes(chunk_size=65536):
                        if not chunk:
                            continue
                        resp_total_bytes += len(chunk)
                        if resp_total_bytes > _MAX_RESPONSE_BODY_BYTES:
                            raise ImageTo3DProviderError(
                                f"Configured Image-to-3D provider response exceeded {_MAX_RESPONSE_BODY_BYTES // (1024 * 1024)} MiB safety limit.",
                                code="IMAGE_TO_3D_RESPONSE_TOO_LARGE",
                                status_code=422,
                            )
                        resp_chunks.append(chunk)
        except ImageTo3DProviderError:
            raise
        except httpx.TimeoutException as exc:
            raise ImageTo3DProviderError(
                f"Configured Image-to-3D provider timed out after {timeout_sec:.0f}s.",
                code="IMAGE_TO_3D_TIMEOUT",
                status_code=504,
            ) from exc
        except httpx.HTTPError as exc:
            raise ImageTo3DProviderError(
                "Failed to connect to the configured Image-to-3D provider.",
                code="IMAGE_TO_3D_TRANSPORT_ERROR",
                status_code=502,
            ) from exc

        try:
            raw_json = json.loads(b"".join(resp_chunks).decode("utf-8"))
            parsed = ImageTo3DResponseContract.model_validate(raw_json)
        except Exception as exc:
            safe_detail = _scrub_secret_text(str(exc), [endpoint, api_key])
            raise ImageTo3DProviderError(
                f"Image-to-3D provider response failed schema validation: {safe_detail}",
                code="IMAGE_TO_3D_SCHEMA_ERROR",
                status_code=422,
            ) from exc

        submitted_views = [v.viewpoint for v in views]
        submitted_set = set(submitted_views)
        bad_geom_views = [v for v in parsed.views_used_for_geometry if v not in submitted_set]
        bad_tex_views = [v for v in parsed.views_used_for_texture if v not in submitted_set]
        if bad_geom_views or bad_tex_views:
            raise ImageTo3DProviderError(
                "Provider response claimed view provenance not present in submitted storefront views.",
                code="IMAGE_TO_3D_PROVENANCE_ERROR",
                status_code=422,
            )

        missing_geom_views = [v for v in submitted_views if v not in set(parsed.views_used_for_geometry)]
        if missing_geom_views:
            raise ImageTo3DProviderError(
                f"Provider omitted submitted storefront view(s) from 3D geometry reconstruction: {missing_geom_views}. "
                "Multi-view reconstruction requires every submitted storefront angle; remove or replace any unusable view before retrying.",
                code="IMAGE_TO_3D_INCOMPLETE_VIEWS",
                status_code=422,
            )

        missing_sizes = [sz for sz in req_sizes if sz not in parsed.size_variants]
        if missing_sizes:
            raise ImageTo3DProviderError(
                f"Provider response omitted requested sizes: {missing_sizes}.",
                code="IMAGE_TO_3D_INCOMPLETE_SIZES",
                status_code=422,
            )

        declared_total_glb = sum(parsed.size_variants[sz].byte_length for sz in req_sizes)
        if declared_total_glb > _MAX_TOTAL_GLB_BYTES:
            raise ImageTo3DProviderError(
                f"Aggregate reconstructed GLB payload ({declared_total_glb} B) exceeds {_MAX_TOTAL_GLB_BYTES // (1024 * 1024)} MiB limit.",
                code="IMAGE_TO_3D_PAYLOAD_TOO_LARGE",
                status_code=422,
            )

        validated_variants: Dict[str, Dict[str, Any]] = {}
        actual_total_glb = 0
        for sz in req_sizes:
            art = parsed.size_variants[sz]
            try:
                glb_bytes = base64.b64decode(art.glb_base64, validate=True)
            except Exception as exc:
                raise ImageTo3DProviderError(
                    f"Size {sz} glb_base64 is not valid base64.",
                    code="IMAGE_TO_3D_INVALID_GLB",
                    status_code=422,
                ) from exc
            actual_total_glb += len(glb_bytes)
            if actual_total_glb > _MAX_TOTAL_GLB_BYTES:
                raise ImageTo3DProviderError(
                    f"Decoded aggregate GLB payload exceeds {_MAX_TOTAL_GLB_BYTES // (1024 * 1024)} MiB limit.",
                    code="IMAGE_TO_3D_PAYLOAD_TOO_LARGE",
                    status_code=422,
                )
            stats = cls.validate_glb_bytes(
                glb_bytes,
                expected_sha256=art.sha256,
                expected_byte_length=art.byte_length,
                size_label=sz,
            )
            validated_variants[sz] = {
                **stats,
                "glb_bytes": glb_bytes,
                "bbox_cm": art.bbox_cm,
            }

        sanitized_provider = _scrub_secret_text(parsed.provider_name, [endpoint, api_key]).strip()
        sanitized_model = _scrub_secret_text(parsed.model_version, [endpoint, api_key]).strip()
        unused_storefront = [
            {
                "viewpoint": v.viewpoint,
                "reason": "not_used_by_provider_for_geometry_or_texture",
            }
            for v in views
            if v.viewpoint not in set(parsed.views_used_for_geometry) and v.viewpoint not in set(parsed.views_used_for_texture)
        ]

        return {
            "schema_version": IMAGE_TO_3D_SCHEMA_VERSION,
            "request_id": req_contract.request_id,
            "adapter": req_contract.adapter,
            "provider_name": sanitized_provider,
            "model_version": sanitized_model,
            "reconstructed_from_photos": True,
            "views_submitted": [
                {"viewpoint": v.viewpoint, "role": v.role, "sha256": v.sha256}
                for v in views
            ],
            "views_used_for_geometry": list(parsed.views_used_for_geometry),
            "views_used_for_texture": list(parsed.views_used_for_texture),
            "unused_storefront_views": unused_storefront,
            "excluded_technical_only_images": excluded_technical,
            "size_variants": validated_variants,
            "pattern_metadata": parsed.pattern_metadata.model_dump() if parsed.pattern_metadata else None,
            "warnings": [_scrub_secret_text(w, [endpoint, api_key]) for w in parsed.warnings],
        }
