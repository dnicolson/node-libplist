#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include "plist.h"
#include "node.h"

__attribute__((export_name("plist_parse_node")))
plist_t plist_parse_node(const char *data, uint32_t length, plist_format_t *format)
{
    plist_t node = NULL;
    if (plist_from_memory(data, length, &node, format) != PLIST_ERR_SUCCESS ||
        (*format != PLIST_FORMAT_XML && *format != PLIST_FORMAT_BINARY &&
         !PLIST_IS_DICT(node) && !PLIST_IS_ARRAY(node))) {
        plist_free(node);
        return NULL;
    }
    return node;
}

__attribute__((export_name("plist_tree_layout")))
const uint32_t *plist_tree_layout(void)
{
    /* Keep this order in sync with the layout reader in index.ts. */
    static const uint32_t offsets[] = {
        offsetof(struct node, data),
        offsetof(struct node, next),
        offsetof(struct node, children),
        offsetof(struct node_list, begin),
        offsetof(struct node, count),
        offsetof(struct plist_data_s, intval),
        offsetof(struct plist_data_s, length),
        offsetof(struct plist_data_s, type),
    };
    return offsets;
}

__attribute__((export_name("plist_string_from_bytes")))
plist_t plist_string_from_bytes(const char *bytes, uint32_t length)
{
    if (length == UINT32_MAX) {
        return NULL;
    }
    plist_data_t data = plist_new_plist_data();
    if (!data) {
        return NULL;
    }
    data->type = PLIST_STRING;
    data->strval = malloc((size_t)length + 1);
    if (!data->strval) {
        plist_free_data(data);
        return NULL;
    }
    memcpy(data->strval, bytes, length);
    data->strval[length] = '\0';
    data->length = length;
    plist_t node = plist_new_node(data);
    if (!node) {
        plist_free_data(data);
    }
    return node;
}

__attribute__((export_name("plist_new_data_buffer")))
plist_t plist_new_data_buffer(uint32_t length, uint8_t **bytes)
{
    plist_t node = plist_new_data(NULL, length);
    if (!node) {
        return NULL;
    }

    uint8_t *buffer = length ? malloc(length) : NULL;
    if (length && !buffer) {
        plist_free(node);
        return NULL;
    }
    plist_get_data(node)->buff = buffer;
    *bytes = buffer;
    return node;
}

__attribute__((export_name("plist_date_from_unix")))
plist_t plist_date_from_unix(double seconds)
{
    plist_t node = plist_new_unix_date(0);
    if (node) {
        plist_get_data(node)->realval += seconds;
    }
    return node;
}

