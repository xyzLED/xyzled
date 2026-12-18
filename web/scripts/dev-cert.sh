#!/usr/bin/env bash
# Makes a private CA (restricted by name constraints to local addresses only) and
# an HTTPS certificate for the dev server. Install .cert/xyzled-ca.crt on the
# phone once; rerun this script if the PC's IP changes (the CA is kept).
#   bash scripts/dev-cert.sh 192.168.1.20 [more IPs...]
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .cert && cd .cert
export MSYS_NO_PATHCONV=1
if [ ! -f ca.key ]; then
  cat > ca.cnf <<'CNF'
[req]
distinguished_name = dn
prompt = no
x509_extensions = v3
[dn]
CN = xyzLED local dev CA
[v3]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical, permitted;IP:10.0.0.0/255.0.0.0, permitted;IP:172.16.0.0/255.240.0.0, permitted;IP:192.168.0.0/255.255.0.0, permitted;IP:127.0.0.0/255.0.0.0, permitted;DNS:localhost, permitted;DNS:.local
CNF
  openssl req -x509 -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -keyout ca.key -out xyzled-ca.crt -days 3650 -config ca.cnf
fi
SAN="DNS:localhost,IP:127.0.0.1"
for ip in "$@"; do SAN="$SAN,IP:$ip"; done
cat > srv.cnf <<CNF
[req]
distinguished_name = dn
prompt = no
[dn]
CN = xyzLED dev server
[v3]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = $SAN
CNF
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout server.key -out server.csr -config srv.cnf
openssl x509 -req -in server.csr -CA xyzled-ca.crt -CAkey ca.key -CAcreateserial \
  -out server.crt -days 397 -extfile srv.cnf -extensions v3
rm server.csr
openssl x509 -in server.crt -noout -ext subjectAltName
