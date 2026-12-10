# shellcheck shell=bash
# Sourced by build.sh with a fresh work directory and MACOSX_DEPLOYMENT_TARGET set.
# Compile the shipped libraries for the same macOS version as the monitor.
native="$work/native"
sources="$work/source"
mkdir -p "$sources"
while IFS=' ' read -r url sha; do
  fetch_source "$url" "$sha" "$sources"
done < <(python3 -c 'import json,sys; [print(p["sourceUrl"], p["sourceSha256"]) for p in json.load(open(sys.argv[1])).values()]' "$here/dependencies.json")

cmake -S "$sources"/pcre2-* -B "$work/pcre2-build" -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_INSTALL_PREFIX="$native/pcre2" -DCMAKE_INSTALL_NAME_DIR="$native/pcre2/lib" \
  -DBUILD_SHARED_LIBS=ON -DBUILD_STATIC_LIBS=OFF -DPCRE2_BUILD_TESTS=OFF -DPCRE2_BUILD_PCRE2GREP=OFF
cmake --build "$work/pcre2-build" --parallel 4
cmake --install "$work/pcre2-build"
meson setup "$work/dtc-build" "$sources"/dtc-* --prefix="$native/dtc" --buildtype=release \
  -Dtools=false -Dtests=false -Dpython=disabled -Dyaml=disabled
meson compile -C "$work/dtc-build" -j4
meson install --no-rebuild -C "$work/dtc-build"
mkdir "$work/gettext-build"
(cd "$work/gettext-build" && "$sources"/gettext-*/gettext-runtime/configure \
  --prefix="$native/gettext" --disable-static --disable-java --disable-csharp --without-libiconv-prefix && make -j4 -C intl install)

# The upstream generic symbol probe omits the SDK declaration and mistakes macOS 27's pipe2
# for a Sonoma API. With its declaration Clang selects GLib's existing pipe/fcntl fallback.
glib_sources=("$sources"/glib-*)
glib_source="${glib_sources[0]}"
patch -d "$glib_source" -p0 <<'PATCH'
--- meson.build
+++ meson.build
@@ -834,4 +834,5 @@
 foreach f : functions
-  if cc.has_function(f)
+  function_prefix = f == 'pipe2' ? '#include <unistd.h>' : ''
+  if cc.has_function(f, prefix : function_prefix)
     define = 'HAVE_' + f.underscorify().to_upper()
     glib_conf.set(define, 1)
PATCH
export PKG_CONFIG_PATH="$native/pcre2/lib/pkgconfig"
CPPFLAGS="-I$native/gettext/include" CFLAGS="-I$native/gettext/include -Werror=unguarded-availability" LDFLAGS="-L$native/gettext/lib" \
  meson setup "$work/glib-build" "$glib_source" --prefix="$native/glib" --buildtype=release \
    -Dtests=false -Dintrospection=disabled -Dnls=disabled -Dman-pages=disabled --wrap-mode=nodownload
meson compile -C "$work/glib-build" -j4
meson install --no-rebuild -C "$work/glib-build"
export PKG_CONFIG_PATH="$native/glib/lib/pkgconfig:$native/dtc/lib/pkgconfig:$PKG_CONFIG_PATH"
