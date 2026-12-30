FROM almalinux:8@sha256:768bedc30fe0a536adb0a65d2eddb7caad364e514fbddd0ae9e026975f590342 AS tools

RUN dnf install -y ca-certificates rpm-build rpm-sign createrepo_c gnupg2 tar gzip \
    && dnf module enable -y nodejs:18 \
    && dnf install -y nodejs \
    && dnf clean all

FROM fedora:44@sha256:15da97ed9aa94dd3d92c3925eb89520f6c80e07ea7ee24cba848d1f8b6912b3e AS test

RUN dnf install -y ca-certificates rpm-build rpm-sign createrepo_c gnupg2 nodejs npm tar gzip cpio qemu-user-static \
    && dnf clean all

WORKDIR /work

COPY package.json .gitignore LICENSE README.md DEVELOPMENT.md Dockerfile ./
COPY .github .github/
COPY pgp pgp/
COPY packaging packaging/
COPY scripts scripts/
COPY templates templates/

RUN npm test
