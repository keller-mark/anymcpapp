"""Vitessce as an anywidget.

A simplified version of ``vitessce.widget.VitessceWidget`` from vitessce-python: it takes a
Vitessce JSON configuration (no ``VitessceConfig`` object, no local data server, no plugins,
no page mode). Data on the origins in ``DATA_DOMAINS`` (declared in ``_csp``, which MCP App hosts
enforce) is fetched by the view. Zarr stores elsewhere are read through the kernel/server, like
vitessce-python's ``_zarr_get`` commands: the view calls
``experimental.invoke("anymcpapp_fetch", ...)``, answered by this class's command (in Jupyter or
on anymcpapp's Python server), or by the fetch proxy of anymcpapp's frontend-only server
(``--proxy``).

In a notebook::

    from vitessce_widget import Vitessce
    Vitessce(config={...})
"""

from __future__ import annotations

import pathlib
import re
from typing import Any

import anywidget
import traitlets
from anywidget.experimental import command

from ._proxy import FETCH_COMMAND, fetch_command

__all__ = ["DATA_DOMAINS", "FETCH_COMMAND", "SAMPLE_CONFIG", "Vitessce", "disallowed_urls", "proxied_urls"]

HERE = pathlib.Path(__file__).parent

#: AWS regions with S3 endpoints. Each gets ``s3.<region>.amazonaws.com`` (path-style) and
#: ``*.s3.<region>.amazonaws.com`` (virtual-hosted-style) URLs.
AWS_REGIONS = [
    "us-east-1", "us-east-2", "us-west-1", "us-west-2",
    "ca-central-1", "ca-west-1", "mx-central-1", "sa-east-1",
    "eu-west-1", "eu-west-2", "eu-west-3", "eu-central-1", "eu-central-2",
    "eu-north-1", "eu-south-1", "eu-south-2",
    "ap-east-1", "ap-south-1", "ap-south-2", "ap-northeast-1", "ap-northeast-2", "ap-northeast-3",
    "ap-southeast-1", "ap-southeast-2", "ap-southeast-3", "ap-southeast-4", "ap-southeast-5", "ap-southeast-7",
    "me-south-1", "me-central-1", "il-central-1", "af-south-1",
]  # fmt: skip

#: Origins that Vitessce configurations may load data from, as CSP host sources
#: (``https://*.example.com`` matches every subdomain of example.com, but not example.com itself).
DATA_DOMAINS = [
    # vitessce.io subdomains (e.g. data-1.vitessce.io)
    "https://vitessce.io",
    "https://*.vitessce.io",
    # AWS S3
    "https://s3.amazonaws.com",
    "https://*.s3.amazonaws.com",
    *(f"https://s3.{r}.amazonaws.com" for r in AWS_REGIONS),
    *(f"https://*.s3.{r}.amazonaws.com" for r in AWS_REGIONS),
    # Google Cloud Storage
    "https://storage.googleapis.com",
    "https://*.storage.googleapis.com",
    # Cloudflare R2 (public r2.dev URLs and the S3-compatible API, e.g. presigned URLs)
    "https://*.r2.dev",
    "https://*.r2.cloudflarestorage.com",
]

_DATA_URL_GCS = "https://storage.googleapis.com/vitessce-demo-data/habib-2017/habib17.processed.h5ad.zarr"

#: Shown when the tool is called without a config.
SAMPLE_CONFIG: dict[str, Any] = {
    "version": "1.0.16",
    "name": "Habib et al., Nature Methods 2017",
    "description": "snRNA-seq of mouse brain nuclei (AnnData Zarr store on Google Cloud Storage)",
    "datasets": [
        {
            "uid": "A",
            "name": "Habib 2017",
            "files": [
                {
                    "fileType": "anndata.zarr",
                    "url": _DATA_URL_GCS,
                    "options": {
                        "obsEmbedding": [{"path": "obsm/X_umap", "embeddingType": "UMAP", "dims": [0, 1]}],
                        "obsSets": [{"name": "Cell Type", "path": "obs/CellType"}],
                        "obsFeatureMatrix": {"path": "X"},
                    },
                }
            ],
        }
    ],
    "coordinationSpace": {"embeddingType": {"A": "UMAP"}},
    "layout": [
        {"component": "scatterplot", "coordinationScopes": {"embeddingType": "A"}, "x": 0, "y": 0, "w": 8, "h": 12},
        {"component": "obsSets", "x": 8, "y": 0, "w": 4, "h": 6},
        {"component": "featureList", "x": 8, "y": 6, "w": 4, "h": 6},
    ],
    "initStrategy": "auto",
}

_URL_KEY = re.compile(r"url$", re.IGNORECASE)


def _host_matches(host: str, pattern: str) -> bool:
    """CSP host-source matching for an https origin: exact, or ``*.`` suffix (one or more labels)."""
    scheme, _, pattern_host = pattern.partition("://")
    if scheme != "https":
        return False
    if pattern_host.startswith("*."):
        return host.endswith(pattern_host[1:])
    return host == pattern_host


def _data_urls(value: Any) -> list[str]:
    """String values of ``url``/``*Url`` keys anywhere inside ``value``."""
    found: list[str] = []
    if isinstance(value, dict):
        for k, v in value.items():
            if isinstance(v, str) and _URL_KEY.search(str(k)):
                found.append(v)
            else:
                found.extend(_data_urls(v))
    elif isinstance(value, list):
        for v in value:
            found.extend(_data_urls(v))
    return found


def _allowed(url: str, domains: list[str]) -> bool:
    m = re.match(r"^https://([^/:?#]+)(?::443)?(?:[/?#]|$)", url)
    return bool(m and any(_host_matches(m.group(1).lower(), d) for d in domains))


def _zarr_store(file: Any) -> bool:
    """Files whose ``url`` Vitessce reads as a Zarr store (so it can come through the proxy)."""
    file_type = file.get("fileType", "") if isinstance(file, dict) else ""
    return isinstance(file_type, str) and "zarr" in file_type and not file_type.endswith(".zip")


def _files(config: dict[str, Any]) -> list[Any]:
    return [f for d in config.get("datasets") or [] if isinstance(d, dict) for f in d.get("files") or []]


def proxied_urls(config: dict[str, Any], domains: list[str] = DATA_DOMAINS) -> list[str]:
    """Zarr store URLs that the view's CSP blocks: the view reads them through the server."""
    return [f["url"] for f in _files(config)
            if _zarr_store(f) and isinstance(f.get("url"), str) and f["url"].startswith("https://")
            and not _allowed(f["url"], domains)]


def disallowed_urls(config: dict[str, Any], domains: list[str] = DATA_DOMAINS) -> list[str]:
    """Data URLs in a Vitessce config that can't load: blocked by the view's CSP, and not a Zarr store."""
    proxied = set(proxied_urls(config, domains))
    return [u for u in _data_urls(config.get("datasets", [])) if u not in proxied and not _allowed(u, domains)]


class Vitessce(anywidget.AnyWidget):
    """Vitessce: interactive visualization of spatial and single-cell data (AnnData/SpatialData/OME-Zarr,
    OME-TIFF, CSV, ...) from a Vitessce JSON view config (https://vitessce.io/docs/view-config-json/).

    Data URLs (`datasets[].files[].url`, and any `*Url` options) must be absolute https URLs. The
    view fetches directly from vitessce.io or its subdomains, AWS S3 buckets (s3.amazonaws.com,
    <bucket>.s3.amazonaws.com, regional s3.<region>.amazonaws.com endpoints), Google Cloud Storage
    (storage.googleapis.com) and Cloudflare R2 (*.r2.dev, *.r2.cloudflarestorage.com). Zarr-based
    files (fileType containing "zarr", e.g. anndata.zarr, spatialdata.zarr, image.ome-zarr) on
    any other public https host are read through the server instead, if it offers that; other
    file types must be on the hosts above. The user can pan, zoom and select in the view; their
    changes update `config` (e.g. its coordinationSpace)."""

    _esm = HERE / "widget.js"
    _css = HERE / "widget.css"
    _csp = {"connectDomains": DATA_DOMAINS, "resourceDomains": DATA_DOMAINS}

    config = traitlets.Dict(
        SAMPLE_CONFIG,
        help=(
            "Vitessce view config JSON (with version, datasets, coordinationSpace, layout, initStrategy). "
            "The user's interactions in the view (pan, zoom, selections, ...) update this value, so it can "
            "differ from the config you last set. Setting it replaces the whole config. Before changing it, "
            "decide whether the user wants to edit the current view or replace it. To edit it (e.g. 'select "
            "gene A', 'color by cell type B'), first read the current state and change only the relevant "
            "parts, so the user's own changes are kept. Skip that read only when the user clearly wants "
            "an entirely new config, e.g. a different dataset or layout from scratch."
        ),
    ).tag(sync=True)
    height = traitlets.Int(600, help="Height of the view in pixels").tag(sync=True)
    theme = traitlets.Enum(
        ["auto", "light", "dark"], "auto", help="Color theme; auto follows the system preference"
    ).tag(sync=True)
    # Not a tool argument: lets the view warn about data URLs that the CSP will block.
    _data_domains = traitlets.List(DATA_DOMAINS).tag(sync=True)

    @traitlets.validate("config")
    def _check_data_urls(self, proposal):
        bad = disallowed_urls(proposal["value"], self._data_domains)
        if bad:
            raise traitlets.TraitError(
                "These data URLs are not on an allowed origin (absolute https URLs on vitessce.io, "
                "AWS S3, Google Cloud Storage or Cloudflare R2; Zarr stores may be on any public https "
                f"host): {', '.join(bad[:10])}"
            )
        return proposal["value"]

    @command
    def anymcpapp_fetch(self, msg, buffers):
        """Fetch Zarr keys / byte ranges the view's CSP blocks (``experimental.invoke("anymcpapp_fetch")``)."""
        return fetch_command(msg)
