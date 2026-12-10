# OpenWrt 23.05 with the tools Modem Health's backend uses, for tests.
# Same release as GL.iNet firmware 4.x (GL-BE9300: OpenWrt 23.05).
FROM openwrt/rootfs:x86-64-23.05.6
RUN mkdir -p /var/lock /var/run && for i in 1 2 3 4 5 6 7 8; do opkg update; opkg install curl openssl-util && break; [ $i = 8 ] && exit 1; sleep 30; done && rm -rf /tmp/opkg-lists
