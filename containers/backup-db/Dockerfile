FROM postgres:18-alpine
RUN apk add --no-cache restic
COPY --chmod=755 backup.sh forget.sh /usr/src/app/

RUN echo '30  *  *  *  *    /usr/src/app/backup.sh' >> /etc/crontabs/root
RUN echo '10  0  *  *  */2    /usr/src/app/forget.sh' >> /etc/crontabs/root

CMD ["crond", "-l", "2", "-f"]
