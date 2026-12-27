# Mi Bodega

App web instalable (PWA) para llevar el inventario de una bodega de vinos personal: lee las etiquetas con IA (Gemini o Claude), detecta vinos repetidos y funciona sin conexión.

No necesita compilación: son archivos estáticos. Los vinos, las fotos y la clave de API se guardan solo en el móvil y nunca en este repositorio.

## Publicar en GitHub Pages

*Settings → Pages → Deploy from a branch → `main` → `/ (root)` → Save.*

Con el plan gratuito de GitHub, el repositorio tiene que ser público para usar Pages.

## Instalar en Android

1. Abre la dirección publicada en Chrome.
2. Menú ⋮ → *Añadir a pantalla de inicio* → *Instalar*.
3. En Ajustes, pega tu clave de API y compruébala.

## Archivos

| Archivo | Contenido |
|---|---|
| `index.html` | Pantallas y diálogos |
| `styles.css` | Diseño |
| `app.js` | Lógica, IndexedDB e integración con la IA |
| `sw.js` | Funcionamiento sin conexión |
| `manifest.json` | Instalación como app |

Tipografía: Alegreya Sans y Alegreya, con licencia SIL Open Font License (`fonts/LICENSE.txt`).
