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

__attribute__((export_name("plist_first_child")))
plist_t plist_first_child(plist_t node)
{
    return node_first_child((node_t)node);
}

__attribute__((export_name("plist_next_child")))
plist_t plist_next_child(plist_t node)
{
    return node_next_sibling((node_t)node);
}

__attribute__((export_name("plist_bytes")))
const char *plist_bytes(plist_t node, uint64_t *length)
{
    plist_data_t data = plist_get_data(node);
    *length = data->length;
    return data->type == PLIST_DATA ? (const char *)data->buff : data->strval;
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

__attribute__((export_name("plist_integer")))
uint64_t plist_integer(plist_t node)
{
    return plist_get_data(node)->intval;
}

__attribute__((export_name("plist_real")))
double plist_real(plist_t node)
{
    return plist_get_data(node)->realval;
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

__attribute__((export_name("plist_date_to_unix")))
double plist_date_to_unix(plist_t node)
{
    return plist_get_data(node)->realval + 978307200.0;
}
