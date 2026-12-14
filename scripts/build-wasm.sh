#!/bin/bash

set -e

# WASM build script for libplist using WASI

WASI_SDK_PATH=${WASI_SDK_PATH:-"/opt/wasi-sdk"}

echo "Building libplist to WASM with WASI..."

cd libplist

# Configure and build with WASI
if [ ! -f "configure" ]; then
    echo "Running autogen.sh..."
    NOCONFIGURE=1 ./autogen.sh
fi

# Set WASI environment
export CC="$WASI_SDK_PATH/bin/clang"
export CXX="$WASI_SDK_PATH/bin/clang++"
export AR="$WASI_SDK_PATH/bin/ar"
export RANLIB="$WASI_SDK_PATH/bin/ranlib"
export CFLAGS="--target=wasm32-wasip1 -O3 -flto -msimd128"
export LDFLAGS="--target=wasm32-wasip1"

# Configure with WASI
echo "Configuring libplist for WASI..."
./configure \
    --host=wasm32-wasip1 \
    --disable-shared \
    --enable-static \
    --without-cython

# Build only what we need
echo "Building libplist..."
make clean
make -C libcnary
make -C src

cd ..

# Create dist directory
mkdir -p dist

# Create WASM module with WASI
echo "Creating WASM module..."
"$WASI_SDK_PATH/bin/clang" \
    --target=wasm32-wasip1 \
    -O3 \
    -flto \
    -msimd128 \
    -Wl,--no-entry \
    -Wl,--export-dynamic \
    -Wl,--allow-undefined \
    -Wl,--export=plist_free \
    -Wl,--export=plist_from_xml \
    -Wl,--export=plist_from_bin \
    -Wl,--export=plist_from_openstep \
    -Wl,--export=plist_to_xml \
    -Wl,--export=plist_to_bin \
    -Wl,--export=plist_new_null \
    -Wl,--export=plist_new_bool \
    -Wl,--export=plist_new_int \
    -Wl,--export=plist_new_uint \
    -Wl,--export=plist_new_real \
    -Wl,--export=plist_new_uid \
    -Wl,--export=plist_new_array \
    -Wl,--export=plist_new_dict \
    -Wl,--export=plist_array_append_item \
    -Wl,--export=plist_dict_set_item \
    -Wl,--export=plist_get_parent \
    -Wl,--export=plist_base64_wrapped \
    -Wl,--wrap=base64encode \
    -Wl,--wrap=base64decode \
    -Wl,--export=malloc \
    -Wl,--export=free \
    -I"./libplist/include" \
    -I"./libplist/src" \
    -I"./libplist/libcnary/include" \
    src/base64.c \
    src/plist_wrapper.c \
    libplist/src/.libs/libplist-2.0.a \
    libplist/libcnary/.libs/libcnary.a \
    -o dist/libplist.wasm

echo "WASM build complete! Pure WASM module created at dist/libplist.wasm"
