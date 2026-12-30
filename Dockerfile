FROM almalinux:8@sha256:768bedc30fe0a536adb0a65d2eddb7caad364e514fbddd0ae9e026975f590342 AS tools

RUN dnf install -y ca-certificates rpm-build rpm-sign createrepo_c gnupg2 tar gzip \
    && dnf module enable -y nodejs:18 \
    && dnf install -y nodejs \
    && dnf clean all
