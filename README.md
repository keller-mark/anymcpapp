# anymcpapp

Reuse current or future Anywidgets as MCP Apps.


👷 New and experimental 🚧

**Goal**: ES modules that follow the [Anywidget](https://github.com/manzt/anywidget) Front-end Module (AFM)
[specification](https://github.com/manzt/anywidget/blob/main/paper/paper.md#a-standard-for-widget-front-end-modules) (`export default { initialize, render }`) should be usable as [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) with minimal extra work.

**Why**: Development of MCP Apps currently involves a lot of boilerplate setup code and security considerations. There may already be an Anywidget for your use case. The AFM spec satisfies most of what you want when developing an MCP App, in terms of state management and I/O. Notice how [galleries of MCP App examples](https://github.com/modelcontextprotocol/ext-apps#examples) are eerily reminiscent of [showcases of Anywidgets](https://anywidget.dev/en/community/): maps, charts, sliders, rich media, etc.

**Caveats**: HTTPS-based MCP Apps need a server-side component, since the MCP/MCP-App protocols involve making POST requests with dynamic IDs in their bodies. Therefore we cannot just host static files (e.g., on GH Pages or AWS S3) and trick the MCP Clients that connect via HTTP such as claude.ai into rendering the static `ui://` HTML that our statically-served files specify (I tried). The next-best solution seems to be:
- If you only need your MCP App to work in Claude Desktop (or any clients that allows stdio-based MCP): Use the local stateless `npx`-based NodeJS anymcpapp server.
- If you need your MCP App to work in Claude.ai (the web app, or any client that only allows HTTP-based MCP): Use the free tier of a serverless platform such as AWS Lambda, Cloudflare, etc. with the Infrastructure-as-Code templates provided here.
- If you work at Anthropic: please update the MCP App protocol so that it is compatible with hosting app definitions in static file hosting services such as GitHub Pages or AWS S3 or JS CDNs, with support for getting/setting values that the MCP App host manages. I do not want to maintain a server just to serve what is effectively a static string value (i.e., my ESM string) and my own key-value store machinery to manage widget state which has the same implementation for every widget.




## Development

See [`dev-docs/README.md`](dev-docs/README.md) for development instructions.

## AI usage disclaimer

The code in this repo has been largely LLM-generated as a proof-of-concept.

## Citation

If you use **anymcpapp** in your work, please consider citing the following
publications:

Anywidget [JOSS paper](https://joss.theoj.org/papers/10.21105/joss.06939) describing
the overall project and vision:

```bibtex
@article{manz2024anywidget,
  title = {anywidget: reusable widgets for interactive analysis and visualization in computational notebooks},
  volume = {9},
  url = {https://doi.org/10.21105/joss.06939},
  doi = {10.21105/joss.06939
  number = {102},
  journal = {Journal of Open Source Software},
  author = {Manz, Trevor and Abdennur, Nezar and Gehlenborg, Nils},
  year = {2024},
  note = {Publisher: The Open Journal},
  pages = {6939},
}
```

Anywidget [SciPy paper](https://proceedings.scipy.org/articles/NRPV2311), detailing
the motivation and approach behind Jupyter Widget ecosystem compatibility:

```bibtex
@inproceedings{manz2024notebooks,
  title = {Any notebook served: authoring and sharing reusable interactive widgets},
  copyright = {https://creativecommons.org/licenses/by/4.0/},
  url = {https://doi.org/10.25080/NRPV2311},
  doi = {10.25080/NRPV2311},
  urldate = {2024-10-07},
  booktitle = {Proceedings of the 23rd {Python} in {Science} {Conference}},
  author = {Manz, Trevor and Gehlenborg, Nils and Abdennur, Nezar},
  month = jul,
  year = {2024},
}
```

## Related work

- https://github.com/peter-gy/anywidget-mcp
  - How anymcpapp differs:
    - Anymcpapp provides NodeJS-based server-side functionality that can be deployed to serverless platforms, with a CLI to generate IaC templates for multiple serverless platforms
    - Anymcpapp enables extracting a JS/CSS bundle from a widget originally defined via Python
    - Anymcpapp provides a CLI to bundle widgets as `.mcpb` files for usage in desktop applications
    - Anymcpapp provides browser-local state management via localStorage (see `--local-state` flag)
    - Anymcpapp provides helpers for proxying `fetch` calls from the widget to the MCP server running the widget (see `--proxy` flag)
