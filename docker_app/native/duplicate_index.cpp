// Exact 256-bit Hamming candidate search. Binary input: little-endian uint64[4].
// Binary output: little-endian uint32(left), uint32(right), uint32(distance).
#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdio>
#include <fstream>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <vector>

struct Hash { std::array<std::uint64_t, 4> words; };
struct Band {
    unsigned shift;
    unsigned width;
    std::vector<std::uint32_t> offsets;
    std::vector<std::uint32_t> postings;
};

static unsigned code(const Hash& hash, unsigned shift, unsigned width) {
    unsigned word = shift / 64, bit = shift % 64;
    std::uint64_t value = hash.words[word] >> bit;
    if (bit + width > 64) value |= hash.words[word + 1] << (64 - bit);
    return unsigned(value & ((std::uint64_t(1) << width) - 1));
}

static unsigned distance(const Hash& left, const Hash& right, unsigned limit) {
    unsigned result = 0;
    for (unsigned i = 0; i < 4; ++i) {
        result += unsigned(__builtin_popcountll(left.words[i] ^ right.words[i]));
        if (result > limit) break;
    }
    return result;
}

static void emit(std::uint32_t left, std::uint32_t right, std::uint32_t distance) {
    unsigned char bytes[12];
    std::uint32_t values[] = {left, right, distance};
    for (unsigned field = 0; field < 3; ++field)
        for (unsigned byte = 0; byte < 4; ++byte)
            bytes[field * 4 + byte] = (values[field] >> (8 * byte)) & 255;
    if (std::fwrite(bytes, sizeof(bytes), 1, stdout) != 1)
        throw std::runtime_error("cannot write candidate stream");
}

int main(int argc, char** argv) {
    try {
        if (argc != 3) throw std::runtime_error("usage: duplicate-index-worker input.bin radius");
        int radius = std::stoi(argv[2]);
        if (radius < 0 || radius > 32) throw std::runtime_error("radius must be between 0 and 32");
        std::ifstream input(argv[1], std::ios::binary | std::ios::ate);
        if (!input) throw std::runtime_error("cannot open input");
        auto size = input.tellg();
        if (size < 0 || std::uint64_t(size) % 32 != 0) throw std::runtime_error("invalid input length");
        std::uint64_t count = std::uint64_t(size) / 32;
        if (count >= std::numeric_limits<std::uint32_t>::max()) throw std::runtime_error("too many hashes");
        std::vector<Hash> hashes(count);
        input.seekg(0);
        // Decode explicitly so the protocol is portable across host architectures.
        for (auto& hash : hashes) {
            unsigned char bytes[32];
            if (!input.read(reinterpret_cast<char*>(bytes), 32)) throw std::runtime_error("short input");
            for (unsigned word = 0; word < 4; ++word) {
                hash.words[word] = 0;
                for (unsigned byte = 0; byte < 8; ++byte)
                    hash.words[word] |= std::uint64_t(bytes[word * 8 + byte]) << (byte * 8);
            }
        }
        std::vector<Band> bands;
        bands.reserve(17);
        // If all 17 bands differ in >=2 bits, total distance is >=34. Therefore
        // probing each exact band and every one-bit variant cannot miss d<=32.
        for (unsigned b = 0, shift = 0; b < 17; ++b) {
            unsigned width = b == 16 ? 16 : 15;
            Band band{shift, width, std::vector<std::uint32_t>((1u << width) + 1, 0),
                      std::vector<std::uint32_t>(count)};
            for (const auto& hash : hashes) ++band.offsets[code(hash, shift, width) + 1];
            for (std::size_t i = 1; i < band.offsets.size(); ++i)
                band.offsets[i] += band.offsets[i - 1];
            auto next = band.offsets;
            for (std::uint32_t i = 0; i < count; ++i)
                band.postings[next[code(hashes[i], shift, width)]++] = i;
            bands.push_back(std::move(band));
            shift += width;
        }
        std::vector<std::uint16_t> weights(count);
        for (std::uint32_t i = 0; i < count; ++i)
            for (auto word : hashes[i].words) weights[i] += __builtin_popcountll(word);
        std::vector<std::uint32_t> visited(count, 0);
        for (std::uint32_t right = 0; right < count; ++right) {
            std::uint32_t epoch = right + 1;
            for (const auto& band : bands) {
                unsigned value = code(hashes[right], band.shift, band.width);
                for (unsigned variant = 0; variant <= band.width; ++variant) {
                    unsigned bucket = variant == band.width ? value : value ^ (1u << variant);
                    for (auto position = band.offsets[bucket]; position < band.offsets[bucket + 1]; ++position) {
                        auto left = band.postings[position];
                        // Postings are in ascending input order.
                        if (left >= right) break;
                        if (visited[left] == epoch) continue;
                        visited[left] = epoch;
                        if (std::abs(int(weights[left]) - int(weights[right])) > radius) continue;
                        unsigned d = distance(hashes[left], hashes[right], unsigned(radius));
                        if (d <= unsigned(radius)) emit(left, right, d);
                    }
                }
            }
        }
        if (std::fflush(stdout) != 0) throw std::runtime_error("cannot flush candidate stream");
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "duplicate index: " << error.what() << '\n';
        return 1;
    }
}
