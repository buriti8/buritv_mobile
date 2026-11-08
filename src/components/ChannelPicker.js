import React from 'react';
import {
    View,
    Text,
    Modal,
    ScrollView,
    Pressable,
    StatusBar,
    useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { FontAwesome6 } from '@react-native-vector-icons/fontawesome6';
import { isTV } from '../constants/config';
import { C } from '../constants/colors';
import { styles } from '../styles/styles';
import useChannelFilter from '../hooks/useChannelFilter';
import ChannelFilters, { EmptyResults } from './ChannelFilters';
import ChannelRow from './ChannelRow';

/**
 * Selector de canal para "varios canales": lista completa con buscador y
 * categorías. Los canales que ya están en pantalla van marcados; elegir uno
 * de esos agrega otra de sus opciones.
 *
 * En TV la lista no aparecía (abría el selector con el buscador, pero sin
 * canales): dentro del Modal el contenedor tomaba solo el alto del
 * encabezado y la FlatList quedaba con alto 0. Ahora:
 *  - el contenedor tiene el alto y ancho de la ventana (no depende de que el
 *    Modal lo estire), con los márgenes seguros como padding;
 *  - la lista es un ScrollView con todas las filas (son pocas decenas), como
 *    la lista principal de TV, sin virtualización que dependa de medir.
 */
export default function ChannelPicker({ visible, channels, favorites, activeIds, onPick, onClose }) {
    // persist = false: elegir categoría aquí no cambia la de la lista principal
    const filter = useChannelFilter(channels, favorites, false);
    const { width: winW, height: winH } = useWindowDimensions();
    const insets = useSafeAreaInsets();
    const { items } = filter;

    return (
        <Modal
            visible={visible}
            animationType="fade"
            onRequestClose={onClose}
            supportedOrientations={['portrait', 'landscape']}
            statusBarTranslucent
        >
            <View
                style={[
                    styles.container,
                    {
                        width: winW,
                        height: winH,
                        paddingTop: insets.top,
                        paddingBottom: insets.bottom,
                        paddingLeft: insets.left,
                        paddingRight: insets.right,
                    },
                ]}
            >
                <StatusBar hidden={isTV} barStyle="light-content" backgroundColor={C.bg} />
                <View style={styles.pickerHead}>
                    <FontAwesome6 name="plus" size={isTV ? 20 : 16} color={C.accentSoft} iconStyle="solid" />
                    <Text style={styles.pickerTitle} numberOfLines={1}>
                        Agregar a la vista
                    </Text>
                    <Pressable
                        focusable={isTV}
                        onPress={onClose}
                        hitSlop={10}
                        accessibilityLabel="Cerrar"
                        style={({ focused }) => [styles.iconBtn, focused && styles.ctrlBtnFocused]}
                    >
                        <FontAwesome6 name="xmark" size={16} color={C.chalk} iconStyle="solid" />
                    </Pressable>
                </View>
                <ChannelFilters filter={filter} totalCount={channels.length} />
                <ScrollView
                    style={styles.list}
                    contentContainerStyle={isTV ? styles.listContentTV : styles.listContent}
                    showsVerticalScrollIndicator={false}
                    keyboardShouldPersistTaps="handled"
                    keyboardDismissMode="on-drag"
                >
                    {items.length ? (
                        items.map(({ ch, index }, i) => (
                            <ChannelRow
                                key={ch.id}
                                item={ch}
                                index={index}
                                active={!!activeIds?.has(ch.id)}
                                favorite={favorites.has(ch.id)}
                                hasTVPreferredFocus={isTV && i === 0}
                                onPress={onPick}
                            />
                        ))
                    ) : (
                        <EmptyResults query={filter.query.trim()} onClear={filter.clear} />
                    )}
                </ScrollView>
            </View>
        </Modal>
    );
}
