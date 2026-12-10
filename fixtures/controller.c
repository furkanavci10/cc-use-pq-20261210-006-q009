#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

enum { CAPACITY = 8, BOOT = 17 };
enum { PRESENT = 1, PLUG = 2, ENABLED = 4, ENERGIZED = 8, SELF_TEST = 16 };
enum { IDLE = PRESENT | ENABLED | SELF_TEST };

struct header {
    char magic[4];
    uint16_t abi;
    uint16_t stride;
    uint32_t capacity;
    uint32_t boot;
    uint32_t cursor;
    uint32_t capture_tick;
    uint32_t begin;
    uint32_t end;
    uint32_t checksum;
    uint32_t reserved;
};

struct slot {
    uint32_t begin;
    uint32_t sequence;
    uint32_t tick;
    uint16_t port;
    uint16_t bits;
    uint16_t fault;
    uint16_t available_amps;
    uint32_t session;
    int32_t meter_watts;
    uint32_t reserved;
    uint32_t checksum;
    uint32_t end;
};

struct recorder {
    struct header head;
    struct slot slots[CAPACITY];
};

_Static_assert(sizeof(struct header) == 40, "header layout");
_Static_assert(sizeof(struct slot) == 40, "slot layout");
_Static_assert(offsetof(struct slot, checksum) == 32, "slot CRC");
_Static_assert(offsetof(struct slot, end) == 36, "slot commit marker");

static uint32_t checksum(const void *data, size_t bytes) {
    uint32_t crc = UINT32_C(0xffffffff);
    const unsigned char *p = data;
    for (size_t i = 0; i < bytes; ++i) {
        crc ^= p[i];
        for (unsigned bit = 0; bit < 8; ++bit) {
            uint32_t mask = (uint32_t)-(int32_t)(crc & 1u);
            crc = (crc >> 1) ^ (UINT32_C(0xedb88320) & mask);
        }
    }
    return ~crc;
}

static void observe(struct recorder *rec, uint32_t tick, uint16_t port, uint16_t bits,
                    uint16_t fault, uint16_t amps, uint32_t session, int32_t watts) {
    uint32_t seq = ++rec->head.cursor;
    struct slot *row = &rec->slots[(seq - 1) % CAPACITY];
    row->begin = 2 * seq - 1;
    row->sequence = seq;
    row->tick = tick;
    row->port = port;
    row->bits = bits;
    row->fault = fault;
    row->available_amps = amps;
    row->session = session;
    row->meter_watts = watts;
    row->reserved = 0;
    row->checksum = checksum(&row->sequence, 28);
    row->end = 2 * seq;
    row->begin = row->end;
}

static void idle(struct recorder *rec, uint32_t tick, uint16_t port) {
    observe(rec, tick, port, IDLE, 0, port == 1 ? 80 : 32, 0, 0);
}

static int snapshot(struct recorder *rec, const char *path, uint32_t tick) {
    rec->head.capture_tick = tick;
    rec->head.begin = rec->head.end = rec->head.cursor * 2;
    rec->head.checksum = checksum(&rec->head, 32);
    FILE *file = fopen(path, "wb");
    if (file == NULL) {
        fprintf(stderr, "open %s: %s\n", path, strerror(errno));
        return 0;
    }
    int complete = fwrite(rec, sizeof *rec, 1, file) == 1;
    return fclose(file) == 0 && complete;
}

int main(int argc, char **argv) {
    if (argc != 5) {
        return 2;
    }
    int nominal = strcmp(argv[1], "nominal") == 0;
    int torn = strcmp(argv[1], "torn") == 0;
    int repaired = strcmp(argv[1], "repaired") == 0;
    if (!nominal && !torn && !repaired && strcmp(argv[1], "fault") != 0) {
        return 2;
    }
    struct recorder *rec = mmap(NULL, sizeof *rec, PROT_READ | PROT_WRITE,
                                MAP_SHARED | MAP_ANONYMOUS, -1, 0);
    if (rec == MAP_FAILED) {
        return 3;
    }
    memcpy(rec->head.magic, "BAYR", 4);
    rec->head.abi = 1;
    rec->head.stride = sizeof(struct slot);
    rec->head.capacity = CAPACITY;
    rec->head.boot = BOOT;
    idle(rec, 10, 1);
    idle(rec, 12, 2);
    idle(rec, 20, 1);
    idle(rec, 22, 2);
    if (nominal) {
        idle(rec, 30, 1);
    } else {
        observe(rec, 30, 1, IDLE, 44, 0, 0, 0);
    }
    observe(rec, 35, 2, IDLE | PLUG | ENERGIZED, 0, 32, 39, 5000);
    uint32_t mark = rec->slots[4].begin;
    if (torn || repaired) {
        rec->slots[4].begin = mark - 1;
    }
    if (!snapshot(rec, argv[2], 40)) {
        return 4;
    }
    rec->slots[4].begin = mark;
    if (repaired && !snapshot(rec, argv[3], 41)) {
        return 5;
    }
    idle(rec, 50, 1);
    idle(rec, 60, 1);
    idle(rec, 61, 2);
    idle(rec, 71, 2);
    idle(rec, 72, 1);
    idle(rec, 75, 2);
    idle(rec, 81, 1);
    idle(rec, 86, 2);
    if (!snapshot(rec, argv[4], 100)) {
        return 6;
    }
    return munmap(rec, sizeof *rec) == 0 ? 0 : 7;
}
