# OpenWrt 23.05 with LuCI (the same release and theme as on GL.iNet firmware
# 4.x once LuCI is installed there), for tests/luci.test.js. Lua 5.1 with
# cjson and UCI runs the GL.iNet panel's module behind tests/gl/rpc.lua.
FROM openwrt/rootfs:x86-64-23.05.6
RUN mkdir -p /var/lock /var/run && for i in 1 2 3 4 5 6 7 8; do opkg update; opkg install curl openssl-util luci-light lua lua-cjson libuci-lua && break; [ $i = 8 ] && exit 1; sleep 30; done && rm -rf /tmp/opkg-lists
